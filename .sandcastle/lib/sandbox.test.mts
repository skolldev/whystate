import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { BindMountCreateOptions, BindMountSandboxHandle } from "@ai-hero/sandcastle";
import { SANDBOX_KIND, sandboxProvider } from "./sandbox.mts";

// sandboxProvider()'s secret handling (#102), against real bwrap on Linux and
// real Seatbelt on macOS: the token
// reaches a sandboxed shell, but no process command line, on the host or in the
// sandbox, holds it. The wrapper relies on Sandcastle internals, so this is
// what catches a Sandcastle upgrade that puts the token back on the sandbox's argv.
// See "Orchestrator" in docs/agents/testing.md.
//
// Never print the token in a failure message: name the process or file instead.

// Whether the real sandbox can run here. CI sets WHYSTATE_REQUIRE_BWRAP=1, which turns
// a skip into a failure: a regression guard that skips where it matters guards nothing.
function sandboxUnavailable(): string | undefined {
  if (process.platform === "darwin") {
    const trial = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "--", "/usr/bin/true"], { encoding: "utf8" });
    // Inside another Seatbelt sandbox, such as an agent's: macOS refuses to nest them.
    if (trial.status !== 0) return `sandbox-exec failed: ${trial.error?.message ?? (trial.stderr.trim() || `exit code ${trial.status}`)}`;
    return undefined;
  }
  if (process.platform !== "linux") return `the platform is ${process.platform}, not linux or darwin`;
  const which = spawnSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8" });
  if (which.status !== 0) return "bwrap isn't on PATH";
  const trial = spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "true"], { encoding: "utf8" });
  if (trial.status !== 0) {
    const reason = trial.error?.message ?? (trial.stderr.trim() || `exit code ${trial.status}`);
    return `\`bwrap --ro-bind / / --unshare-all true\` failed: ${reason}`;
  }
  return undefined;
}

const unavailable = sandboxUnavailable();
const required = process.env.WHYSTATE_REQUIRE_BWRAP === "1";
const skip = unavailable !== undefined && !required ? `skipped: ${unavailable}` : false;

// An sk-ant- value, unique to this run, with both kinds of quote and a space in it.
// Quoting for a shell rewrites the quotes, so command lines and files are
// searched for RUN_ID, which survives any quoting, as well as the exact value.
const RUN_ID = randomUUID();
const TOKEN = `sk-ant-oat01-whystate-test-${RUN_ID}-it's "quoted" $HOME`;
const holdsToken = (text: string) => text.includes(TOKEN) || text.includes(RUN_ID);

let root: string;
let worktree: string;
let handle: BindMountSandboxHandle | undefined;

before(async () => {
  if (skip) return;
  if (unavailable !== undefined) throw new Error(`WHYSTATE_REQUIRE_BWRAP=1, but ${unavailable}`);
  // realpath: the host's tmpdir may be a symlink (always, on macOS), and the sandbox uses the real path.
  root = realpathSync(mkdtempSync(join(tmpdir(), "whystate-sandbox-test-")));
  worktree = join(root, "worktree");
  mkdirSync(worktree);
  // create() directly, not createSandbox(): no git branch, no install hook.
  // The provider has a create() its public type hides.
  const provider = sandboxProvider() as unknown as {
    create: (options: BindMountCreateOptions) => Promise<BindMountSandboxHandle>;
  };
  handle = await provider.create({
    worktreePath: worktree,
    hostRepoPath: worktree,
    mounts: [{ hostPath: worktree, sandboxPath: worktree }],
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
  });
});

after(async () => {
  await handle?.close();
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

function sandbox(): BindMountSandboxHandle {
  assert.ok(handle, "the sandbox wasn't created");
  return handle;
}

// Every process's command line on the host, keyed by pid, as space-joined argv.
function hostCmdlines(): Map<string, string> {
  const lines = new Map<string, string>();
  if (process.platform === "darwin") {
    const ps = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    for (const line of ps.stdout.split("\n")) {
      const match = /^\s*(\d+)\s(.*)$/.exec(line);
      if (match) lines.set(match[1]!, match[2]!.trim());
    }
    return lines;
  }
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    try {
      lines.set(pid, readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim());
    } catch {
      // The process exited between readdir and read.
    }
  }
  return lines;
}

// The secret files sandboxProvider() wrote: files in whystate-sandbox-secrets-*
// dirs under tmpdir() that hold this run's RUN_ID. Other orchestrators' files
// don't, so they never match.
function filesHoldingToken(): string[] {
  const found: string[] = [];
  for (const dir of readdirSync(tmpdir()).filter((name) => name.startsWith("whystate-sandbox-secrets-"))) {
    let files: string[];
    try {
      files = readdirSync(join(tmpdir(), dir));
    } catch {
      continue;
    }
    for (const file of files) {
      const path = join(tmpdir(), dir, file);
      try {
        if (holdsToken(readFileSync(path, "utf8"))) found.push(path);
      } catch {
        // Another process's file, or removed since the readdir.
      }
    }
  }
  return found;
}

test("$CLAUDE_CODE_OAUTH_TOKEN in a sandboxed sh is the value exactly", { skip }, async () => {
  const result = await sandbox().exec(`printf %s "\${CLAUDE_CODE_OAUTH_TOKEN-}"`);
  assert.equal(result.exitCode, 0, `the sandboxed sh exited ${result.exitCode}`);
  assert.ok(result.stdout !== "", "CLAUDE_CODE_OAUTH_TOKEN isn't set in a sandboxed sh");
  assert.ok(result.stdout === TOKEN, "CLAUDE_CODE_OAUTH_TOKEN in a sandboxed sh differs from the value passed to create()");
});

test("while a sandboxed sleep runs, no process command line holds the token", { skip }, async () => {
  // A duration unique to this run tells its sandbox apart from any other;
  // close() kills it long before 30 seconds are up.
  const marker = `${30 + Math.random()}`.slice(0, 8);
  const sleeping = sandbox().exec(`sleep ${marker}`);
  try {
    // Wait for the sleep's sandbox, so its command line is among those read.
    // bwrap keeps its own argv; sandbox-exec execs the command, leaving `sh -c …`.
    let host = hostCmdlines();
    const ours = () =>
      [...host.values()].some(
        (line) => line.includes(`sleep ${marker}`) && (SANDBOX_KIND === "seatbelt" || (line.startsWith("bwrap ") && line.includes(worktree))),
      );
    for (let tries = 0; !ours() && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      host = hostCmdlines();
    }
    assert.ok(ours(), "the sandboxed sleep never showed up in the host's process list");
    const onHost = [...host].filter(([, line]) => holdsToken(line)).map(([pid, line]) => `pid ${pid} (${line.split(" ")[0]})`);
    assert.deepEqual(onHost, [], `host process command lines hold the token: ${onHost.join(", ")}`);

    // Seatbelt has no PID namespace, so the host's list above holds every
    // sandboxed process, and the sandbox can't run the setuid /bin/ps itself.
    if (SANDBOX_KIND === "seatbelt") return;

    // Read from a second sandboxed process: its own bwrap and sh are among those it lists.
    const listed = await sandbox().exec(
      `for f in /proc/[0-9]*/cmdline; do p=\${f#/proc/}; printf '%s ' "\${p%/cmdline}"; tr '\\000' ' ' < "$f" 2>/dev/null; echo; done`,
    );
    assert.equal(listed.exitCode, 0, `listing /proc/*/cmdline in the sandbox exited ${listed.exitCode}`);
    const lines = listed.stdout.split("\n").filter((line) => line.trim() !== "");
    assert.ok(lines.length > 0, "listing /proc/*/cmdline in the sandbox printed nothing");
    const inside = lines.filter(holdsToken).map((line) => `pid ${line.split(" ").slice(0, 2).join(" (")})`);
    assert.deepEqual(inside, [], `sandbox process command lines hold the token: ${inside.join(", ")}`);
  } finally {
    // close() kills it; until then, keep the rejection from going unhandled.
    sleeping.catch(() => undefined);
  }
});

// zsh makes heredoc and here-string temp files under $TMPPREFIX (default /tmp/zsh),
// not $TMPDIR, and Seatbelt denies /tmp. Agents commit with heredocs, so a failure
// here makes every unattended run fail its commits (#206, #220).
test("a zsh heredoc and here-string run in the sandbox", { skip }, async () => {
  const zsh = await sandbox().exec("command -v zsh");
  if (zsh.exitCode !== 0) {
    assert.notEqual(SANDBOX_KIND, "seatbelt", "zsh isn't on PATH in the Seatbelt sandbox");
    return;
  }
  const result = await sandbox().exec(`zsh -c 'cat <<<here-string; cat <<EOF
heredoc
EOF'`);
  assert.equal(result.exitCode, 0, `zsh exited ${result.exitCode}: ${result.stderr}`);
  assert.equal(result.stdout, "here-string\nheredoc\n");
});

test("after close(), the secrets file is gone", { skip }, async () => {
  const files = filesHoldingToken();
  assert.equal(files.length, 1, `expected one secrets file holding the token before close(), found ${files.length}`);
  await sandbox().close();
  handle = undefined;
  const left = filesHoldingToken();
  assert.deepEqual(left, [], `secrets files still hold the token after close(): ${left.join(", ")}`);
});
