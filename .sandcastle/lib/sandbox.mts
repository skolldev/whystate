import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { BindMountCreateOptions, BindMountSandboxHandle, SandboxHooks } from "@ai-hero/sandcastle";
import { bwrap } from "@ai-hero/sandcastle/sandboxes/bwrap";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

// The native sandbox for this host: Seatbelt on macOS, Bubblewrap on Linux and WSL2.
// Both see a mount at its own host path, and both throw NativeSandboxUnavailableError
// rather than run unsandboxed.
export const SANDBOX_KIND = process.platform === "darwin" ? "seatbelt" : "bwrap";

// Host caches shared with every sandbox (docs/agents/orchestrator.md, "Host setup").
// Each sandbox gets a fresh private home, so without these every install starts cold.

function pnpmStore(): string {
  const path = execFileSync("pnpm", ["store", "path"], { encoding: "utf8" }).trim();
  mkdirSync(path, { recursive: true });
  return realpathSync(path);
}

// Where Playwright installs browsers by default on this OS.
const playwrightCache = () =>
  process.platform === "darwin" ? join(homedir(), "Library", "Caches", "ms-playwright") : join(homedir(), ".cache", "ms-playwright");

export function sandboxProvider() {
  const store = pnpmStore();
  const corepack = join(homedir(), ".cache", "node", "corepack");
  mkdirSync(corepack, { recursive: true });

  const mounts: { hostPath: string; sandboxPath: string; readonly?: boolean }[] = [
    { hostPath: store, sandboxPath: store },
    { hostPath: realpathSync(corepack), sandboxPath: realpathSync(corepack) },
  ];
  const env: Record<string, string> = {
    npm_config_store_dir: store,
    COREPACK_HOME: corepack,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    // Check and test output is read by agents and pasted into PRs: no ANSI codes.
    NO_COLOR: "1",
  };

  const playwright = existsSync(playwrightCache()) ? realpathSync(playwrightCache()) : undefined;
  if (playwright !== undefined) {
    mounts.push({ hostPath: playwright, sandboxPath: playwright, readonly: true });
    env.PLAYWRIGHT_BROWSERS_PATH = playwright;
  }

  const secrets = secretsDir();
  mounts.push({ hostPath: secrets, sandboxPath: secrets, readonly: true });

  const provider =
    SANDBOX_KIND === "seatbelt"
      ? seatbelt({
          mounts,
          env,
          // Headless Chromium for the Playwright smoke test. Playwright launches it
          // with --no-sandbox, which Seatbelt needs: macOS refuses nested sandboxes.
          machServices: {
            register: ["org.chromium.*"],
            lookup: ["org.chromium.Chromium.MachPortRendezvousServer.*"],
          },
        })
      : bwrap({ mounts, env });
  return withSecretsInFile(provider, secrets);
}

// Secrets don't reach the sandbox through `env` (#102). bwrap() turns every env
// entry into `--setenv KEY VALUE` on its own command line, and the sandbox's
// PID 1 keeps that argv, so any `ps`, `pgrep -a` or test harness's process dump
// printed CLAUDE_CODE_OAUTH_TOKEN into logs, transcripts and PRs. Instead each
// sandbox gets a mode-0600 file in `dir` (mounted read-only at the same path),
// and every command sources it first, so only the file's path is in any argv.
// This keeps the token out of process lists, not away from the agent: `claude`
// needs it in its environment, where any process of the same uid can read it.
// seatbelt() passes env through the process environment, not argv, but goes
// through the same file so both providers keep secrets out of create()'s options.

export const SECRET_PREFIX = "sk-ant-";
const isSecret = (key: string, value: string) => key === "CLAUDE_CODE_OAUTH_TOKEN" || value.startsWith(SECRET_PREFIX);
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// One mode-0700 directory per orchestrator process, however many providers it
// makes. A crash can leave secret files in it; they are mode 0600.
let secrets: string | undefined;
function secretsDir(): string {
  if (secrets === undefined) {
    // realpath: macOS's tmpdir() is under /var, a symlink to /private/var.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "whystate-sandbox-secrets-")));
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    secrets = dir;
  }
  return secrets;
}
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

// What bwrap()'s and seatbelt()'s providers have at runtime; their public type hides `create`.
type CreatingProvider = { create: (options: BindMountCreateOptions) => Promise<BindMountSandboxHandle> };

function withSecretsInFile<P extends object>(provider: P, dir: string): P {
  const target = provider as unknown as CreatingProvider;
  const create = target.create;
  if (typeof create !== "function") throw new Error(`sandboxProvider: ${SANDBOX_KIND}() returned a provider without create()`);

  // Replaced in place, not spread into a new object: markNativeSandboxProvider()
  // marks the provider object itself (a WeakSet), and a copy would lose the mark.
  target.create = async (options) => {
    const env: Record<string, string> = {};
    const lines: string[] = [];
    for (const [key, value] of Object.entries(options.env)) {
      if (!isSecret(key, value)) {
        env[key] = value;
        continue;
      }
      // Never name the value: sh would print it in a "not found" error on every exec.
      if (!SHELL_NAME.test(key)) throw new Error(`sandboxProvider: secret env key ${JSON.stringify(key)} isn't a shell variable name`);
      lines.push(`${key}=${shellQuote(value)}`);
    }
    const file = join(dir, `${randomUUID()}.env`);
    writeFileSync(file, lines.map((line) => `${line}\n`).join(""), { mode: 0o600, flag: "wx" });

    let handle: BindMountSandboxHandle;
    try {
      handle = await create.call(provider, { ...options, env });
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
    return {
      ...handle,
      // TMPPREFIX: zsh makes heredoc temp files under it (default /tmp/zsh), not
      // under $TMPDIR, and Seatbelt denies /tmp. seatbelt() sets TMPDIR after our
      // env, so it can only be derived here, inside the sandbox.
      exec: async (command, opts) =>
        handle.exec(`set -a; . ${shellQuote(file)}; set +a; export TMPPREFIX="\${TMPDIR:-/tmp}/zsh"; ${command}`, opts),
      close: async () => {
        try {
          await handle.close();
        } finally {
          rmSync(file, { force: true });
        }
      },
    };
  };
  return provider;
}

export const hooks: SandboxHooks = {
  sandbox: {
    onSandboxReady: [
      { command: "pnpm install --frozen-lockfile --prefer-offline", timeoutMs: 15 * 60_000 },
    ],
  },
};
