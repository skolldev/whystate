import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type BranchWorktree, containsMain, updateFromMain } from "./rerun.mts";
import { sh } from "./shell.mts";

// The orchestrator's host-side git helpers, against real temporary repos: a bare
// `origin`, a clone that pushes to its main, and a clone on the ticket's branch.
// See "Orchestrator" in docs/agents/testing.md.

const BRANCH = "agent/issue-1";
let root: string;
const savedEnv = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };

before(() => {
  root = mkdtempSync(join(tmpdir(), "whystate-rerun-"));
  // Keep the host's git config (signing, hooks, default branch) out of the test.
  const config = join(root, "gitconfig");
  writeFileSync(config, "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n");
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const git = async (cwd: string, ...args: string[]) => (await sh("git", args, { cwd })).stdout.trim();

async function commit(cwd: string, file: string, content: string): Promise<void> {
  writeFileSync(join(cwd, file), content);
  await git(cwd, "add", file);
  await git(cwd, "commit", "-m", `edit ${file}`);
}

interface Repos {
  /** Pushes new commits to origin's main. */
  upstream: string;
  /** The ticket's worktree, on BRANCH, one commit ahead of main. */
  worktree: BranchWorktree;
  /** Commands the helpers ran in the sandbox. */
  execs: string[];
}

let count = 0;

async function repos(): Promise<Repos> {
  const dir = join(root, String(count++));
  const origin = join(dir, "origin.git");
  const upstream = join(dir, "upstream");
  const work = join(dir, "work");
  await sh("git", ["init", "--bare", origin]);
  await sh("git", ["clone", origin, upstream]);
  await commit(upstream, "shared.txt", "base\n");
  await commit(upstream, "main.txt", "base\n");
  await git(upstream, "push", "origin", "main");
  await sh("git", ["clone", origin, work]);
  await git(work, "switch", "-c", BRANCH);
  await commit(work, "branch.txt", "work\n");
  const execs: string[] = [];
  const worktree: BranchWorktree = {
    branch: BRANCH,
    worktreePath: work,
    exec: async (command) => {
      execs.push(command);
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  };
  return { upstream, worktree, execs };
}

async function pushToMain(upstream: string, file: string, content: string): Promise<void> {
  await commit(upstream, file, content);
  await git(upstream, "push", "origin", "main");
}

const head = (w: BranchWorktree) => git(w.worktreePath, "rev-parse", "HEAD");

/** Whether a merge is still in progress (works in linked worktrees too, unlike checking .git/MERGE_HEAD). */
const merging = async (w: BranchWorktree) =>
  (await sh("git", ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], { cwd: w.worktreePath, allowFailure: true })).code === 0;

describe("updateFromMain and containsMain", () => {
  test("a clean merge brings in main's commits, keeps the branch's, and reinstalls dependencies", async () => {
    const { upstream, worktree, execs } = await repos();
    await pushToMain(upstream, "main.txt", "new on main\n");
    const headBefore = await head(worktree);

    assert.deepEqual(await updateFromMain(worktree), { kind: "merged" });

    assert.equal(await containsMain(worktree), true);
    assert.equal(await git(worktree.worktreePath, "merge-base", "--is-ancestor", headBefore, "HEAD"), "");
    assert.equal(readFileSync(join(worktree.worktreePath, "main.txt"), "utf8"), "new on main\n");
    assert.deepEqual(execs, ["pnpm install --frozen-lockfile --prefer-offline"]);
  });

  test("a branch that already contains main is left alone", async () => {
    const { worktree, execs } = await repos();
    const headBefore = await head(worktree);

    assert.deepEqual(await updateFromMain(worktree), { kind: "up-to-date" });

    assert.equal(await containsMain(worktree), true);
    assert.equal(await head(worktree), headBefore);
    assert.deepEqual(execs, []);
  });

  test("a conflicting merge is aborted, leaving the branch as it was", async () => {
    const { upstream, worktree, execs } = await repos();
    await commit(worktree.worktreePath, "shared.txt", "from the branch\n");
    await pushToMain(upstream, "shared.txt", "from main\n");
    const headBefore = await head(worktree);

    const result = await updateFromMain(worktree);

    assert.equal(result.kind, "conflict");
    assert.deepEqual(result.kind === "conflict" && result.files, ["shared.txt"]);
    assert.equal(await head(worktree), headBefore);
    assert.equal(await merging(worktree), false, "the merge is still in progress");
    assert.equal(await git(worktree.worktreePath, "status", "--porcelain"), "");
    assert.equal(await containsMain(worktree), false);
    assert.deepEqual(execs, []);
  });

  test("uncommitted work is not merged over or thrown away", async () => {
    const { upstream, worktree, execs } = await repos();
    // Main conflicts with the branch elsewhere, so a merge would need `merge --abort`.
    await commit(worktree.worktreePath, "shared.txt", "from the branch\n");
    await pushToMain(upstream, "shared.txt", "from main\n");
    writeFileSync(join(worktree.worktreePath, "branch.txt"), "uncommitted\n");
    const headBefore = await head(worktree);

    const result = await updateFromMain(worktree);

    assert.equal(result.kind, "conflict");
    assert.deepEqual(result.kind === "conflict" && result.files, []);
    assert.match(result.kind === "conflict" ? result.message : "", /uncommitted changes/);
    assert.equal(readFileSync(join(worktree.worktreePath, "branch.txt"), "utf8"), "uncommitted\n");
    assert.equal(await head(worktree), headBefore);
    assert.equal(await merging(worktree), false, "a merge is in progress");
    assert.equal(await containsMain(worktree), false);
    assert.deepEqual(execs, []);
  });
});
