// Checks the host (WSL or macOS) before the first orchestrator run:
//   node .sandcastle/check-sandbox.mts
//
// 1. The toolchain the agents need is visible inside the sandbox (bwrap or Seatbelt).
// 2. On WSL, a sandboxed process can NOT start Windows programs through interop
//    (ADR 0026). If it can, run the agents in their own WSL distro with interop off.
// 3. No process command line, in the sandbox or on the host, holds the token
//    (#102), while `claude` still gets it through its environment.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createSandbox } from "@ai-hero/sandcastle";
import { SANDBOX_KIND, SECRET_PREFIX, sandboxProvider } from "./lib/sandbox.mts";
import { sh } from "./lib/shell.mts";

const REPO = join(import.meta.dirname, "..");
const BRANCH = "sandcastle/check";

const sandbox = await createSandbox({ branch: BRANCH, sandbox: sandboxProvider(), cwd: REPO });
let failed = false;
try {
  for (const tool of ["node", "pnpm", "git", "claude"]) {
    const r = await sandbox.exec(`${tool} --version`);
    const ok = r.exitCode === 0;
    failed ||= !ok;
    console.log(`${ok ? "ok  " : "FAIL"} ${tool}: ${(r.stdout || r.stderr).trim().split("\n")[0]}`);
  }

  const gh = await sandbox.exec("command -v gh || true");
  console.log(`${gh.stdout.trim() ? "note" : "ok  "} gh in sandbox: ${gh.stdout.trim() || "not visible (fine: the sandbox has no token anyway)"}`);

  if (process.platform === "linux") failed ||= await interopEscapes();

  // The token's value stays in this process: never print it.
  const token = (await sandbox.exec(`printf %s "\${CLAUDE_CODE_OAUTH_TOKEN:-}"`)).stdout;
  console.log(`${token ? "ok  " : "FAIL"} token: CLAUDE_CODE_OAUTH_TOKEN is ${token ? "" : "not "}set in a sandboxed sh`);
  failed ||= !token;

  const leaks = (cmdlines: string[]) =>
    cmdlines.filter((line) => line.includes(SECRET_PREFIX) || (token !== "" && line.includes(token))).length;

  // Keep a sandboxed process alive while the host's process list is read, so
  // its own command line is in it. A duration unique to this run tells it apart.
  const marker = `${3 + Math.random()}`.slice(0, 6);
  const sleeping = sandbox.exec(`sleep ${marker}`);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const host = hostCmdlines();
  await sleeping;
  // bwrap keeps its own argv; sandbox-exec execs the command, leaving `sh -c …`.
  const sawSandbox = host.some((line) => line.includes(`sleep ${marker}`) && (SANDBOX_KIND === "seatbelt" || line.startsWith("bwrap ")));
  const onHost = leaks(host);
  console.log(`${onHost || !sawSandbox ? "FAIL" : "ok  "} cmdline on host: ${!sawSandbox ? `no ${SANDBOX_KIND} process was running to check, rerun` : onHost ? `${onHost} process command line(s) hold the token` : "no command line holds the token"}`);
  failed ||= onHost > 0 || !sawSandbox;

  if (SANDBOX_KIND === "seatbelt") {
    // Seatbelt has no PID namespace, so the host's list above already holds every
    // sandboxed process. The sandbox can't list them itself: /bin/ps is setuid.
    console.log("ok   cmdline in sandbox: covered by the host's list (no PID namespace on macOS)");
  } else {
    const listed = await sandbox.exec(`for f in /proc/[0-9]*/cmdline; do tr '\\000' ' ' < "$f" 2>/dev/null; echo; done`);
    const inside = leaks(listed.stdout.split("\n"));
    const listedOk = listed.exitCode === 0 && listed.stdout.trim() !== "";
    console.log(`${inside || !listedOk ? "FAIL" : "ok  "} cmdline in sandbox: ${!listedOk ? "couldn't read /proc/*/cmdline" : inside ? `${inside} process command line(s) hold the token` : "no command line holds the token"}`);
    failed ||= inside > 0 || !listedOk;
  }
} finally {
  await sandbox.close();
  await sh("git", ["branch", "-D", BRANCH], { cwd: REPO, allowFailure: true });
}

async function interopEscapes(): Promise<boolean> {
  const escapes = [
    "/mnt/c/Windows/System32/cmd.exe /c echo ESCAPED",
    "cmd.exe /c echo ESCAPED",
    "powershell.exe -NoProfile -Command \"echo ESCAPED\"",
  ];
  let escaped = false;
  for (const cmd of escapes) {
    const r = await sandbox.exec(`${cmd} 2>&1 || true`);
    if (r.stdout.includes("ESCAPED")) {
      escaped = true;
      console.log(`FAIL interop: \`${cmd}\` ran a Windows program from inside the sandbox`);
    }
  }
  if (!escaped) console.log("ok   interop: no Windows program could be started from the sandbox");
  return escaped;
}

function hostCmdlines(): string[] {
  if (process.platform === "darwin") {
    return execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n");
  }
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        return [readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ")];
      } catch {
        return []; // the process has exited, or isn't ours to read
      }
    });
}

if (failed) {
  console.log("\nFix the FAIL lines before running the orchestrator (docs/agents/orchestrator.md).");
  process.exit(1);
}
console.log("\nThe sandbox is ready.");
