import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { SandboxHooks } from "@ai-hero/sandcastle";
import { bwrap } from "@ai-hero/sandcastle/sandboxes/bwrap";

// Host caches shared with every sandbox (docs/agents/orchestrator.md, "Host setup").
// Each sandbox gets a fresh private home, so without these every install starts cold.

function pnpmStore(): string {
  const path = execFileSync("pnpm", ["store", "path"], { encoding: "utf8" }).trim();
  mkdirSync(path, { recursive: true });
  return path;
}

export function sandboxProvider() {
  const store = pnpmStore();
  const corepack = join(homedir(), ".cache", "node", "corepack");
  mkdirSync(corepack, { recursive: true });

  const mounts: { hostPath: string; sandboxPath: string; readonly?: boolean }[] = [
    { hostPath: store, sandboxPath: store },
    { hostPath: corepack, sandboxPath: corepack },
  ];
  const env: Record<string, string> = {
    npm_config_store_dir: store,
    COREPACK_HOME: corepack,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    // Check and test output is read by agents and pasted into PRs: no ANSI codes.
    NO_COLOR: "1",
  };

  const playwright = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(playwright)) {
    mounts.push({ hostPath: playwright, sandboxPath: playwright, readonly: true });
    env.PLAYWRIGHT_BROWSERS_PATH = playwright;
  }

  return bwrap({ mounts, env });
}

export const hooks: SandboxHooks = {
  sandbox: {
    onSandboxReady: [
      { command: "pnpm install --frozen-lockfile --prefer-offline", timeoutMs: 15 * 60_000 },
    ],
  },
};
