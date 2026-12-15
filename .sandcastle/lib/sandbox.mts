import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { BindMountCreateOptions, BindMountSandboxHandle, SandboxHooks } from "@ai-hero/sandcastle";
import { bwrap } from "@ai-hero/sandcastle/sandboxes/bwrap";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

export const SANDBOX_KIND = process.platform === "darwin" ? "seatbelt" : "bwrap";

function pnpmStore(): string {
  const path = execFileSync("pnpm", ["store", "path"], { encoding: "utf8" }).trim();
  mkdirSync(path, { recursive: true });
  return realpathSync(path);
}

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
          machServices: {
            register: ["org.chromium.*"],
            lookup: ["org.chromium.Chromium.MachPortRendezvousServer.*"],
          },
        })
      : bwrap({ mounts, env });
  return withSecretsInFile(provider, secrets);
}

export const SECRET_PREFIX = "sk-ant-";
const isSecret = (key: string, value: string) => key === "CLAUDE_CODE_OAUTH_TOKEN" || value.startsWith(SECRET_PREFIX);
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

let secrets: string | undefined;
function secretsDir(): string {
  if (secrets === undefined) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "whystate-sandbox-secrets-")));
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    secrets = dir;
  }
  return secrets;
}
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

type CreatingProvider = { create: (options: BindMountCreateOptions) => Promise<BindMountSandboxHandle> };

function withSecretsInFile<P extends object>(provider: P, dir: string): P {
  const target = provider as unknown as CreatingProvider;
  const create = target.create;
  if (typeof create !== "function") throw new Error(`sandboxProvider: ${SANDBOX_KIND}() returned a provider without create()`);

  target.create = async (options) => {
    const env: Record<string, string> = {};
    const lines: string[] = [];
    for (const [key, value] of Object.entries(options.env)) {
      if (!isSecret(key, value)) {
        env[key] = value;
        continue;
      }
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
