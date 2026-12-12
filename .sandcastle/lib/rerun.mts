import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox } from "@ai-hero/sandcastle";
import * as gh from "./github.mts";
import { sh } from "./shell.mts";

// Resuming a ticket whose branch already has commits (docs/agents/orchestrator.md,
// "Per ticket"). The orchestrator updates the branch from main on the host, and
// tells the session in rerun.md why it runs again and what is already there.

/** How the orchestrator's own ticket comments start, so a re-run can find the last handoff. */
export const HANDOFF_COMMENT = "The agent flow is handing this ticket to a human";
export const BLOCKED_COMMENT = "The agent stopped because it's blocked";

const CI_EXCERPT_LINES = 80;

export type MergeResult =
  | { kind: "up-to-date" }
  /** New commits came in and dependencies were reinstalled. */
  | { kind: "merged" }
  /** The merge was aborted, or not tried; the branch is as it was. */
  | { kind: "conflict"; files: string[]; message: string };

/** What the git helpers use of a sandbox, so tests can pass a plain worktree. */
export type BranchWorktree = Pick<Sandbox, "branch" | "worktreePath" | "exec">;

const gitIn = (worktree: BranchWorktree, args: string[], allowFailure = false) =>
  sh("git", args, { cwd: worktree.worktreePath, allowFailure });

/**
 * Fetch and merge origin/main into the sandbox's branch, on the host. A clean
 * merge that brings in commits gets fresh dependencies; a failed one is aborted.
 * Never rebases.
 */
export async function updateFromMain(worktree: BranchWorktree): Promise<MergeResult> {
  await gitIn(worktree, ["fetch", "origin", "main"]);
  // A session that stopped mid-turn can leave uncommitted work, which `merge --abort` could lose.
  const dirty = (await gitIn(worktree, ["status", "--porcelain", "--untracked-files=no"])).stdout.trim();
  if (dirty) return { kind: "conflict", files: [], message: `Not merged: the worktree has uncommitted changes. Commit them first.\n\n${dirty}` };
  const before = (await gitIn(worktree, ["rev-parse", "HEAD"])).stdout.trim();
  const merge = await gitIn(worktree, ["merge", "--no-edit", "-m", `Merge origin/main into ${worktree.branch}`, "origin/main"], true);
  if (merge.code !== 0) {
    const unmerged = (await gitIn(worktree, ["diff", "--name-only", "--diff-filter=U"], true)).stdout;
    await gitIn(worktree, ["merge", "--abort"], true);
    return {
      kind: "conflict",
      files: unmerged.split("\n").filter(Boolean),
      message: (merge.stdout + merge.stderr).trim(),
    };
  }
  const after = (await gitIn(worktree, ["rev-parse", "HEAD"])).stdout.trim();
  if (after === before) return { kind: "up-to-date" };
  const install = await worktree.exec("pnpm install --frozen-lockfile --prefer-offline");
  if (install.exitCode !== 0) throw new Error(`pnpm install after merging origin/main failed: ${install.stderr || install.stdout}`);
  return { kind: "merged" };
}

/** Whether HEAD contains the current origin/main. */
export async function containsMain(worktree: BranchWorktree): Promise<boolean> {
  return (await gitIn(worktree, ["merge-base", "--is-ancestor", "origin/main", "HEAD"], true)).code === 0;
}

async function whyRunning(n: number, login: string, sameClaim: boolean): Promise<string> {
  if (sameClaim) {
    return "The orchestrator restarted while this ticket's session was running. You are continuing that session, on the branch it left.";
  }
  const comments = await gh.comments(n);
  const last = comments.findLastIndex(
    (c) => c.author.login === login && (c.body.startsWith(HANDOFF_COMMENT) || c.body.startsWith(BLOCKED_COMMENT)),
  );
  if (last === -1) {
    return "The orchestrator restarted and lost the session that was working on this ticket, so this is a new session. Nothing from that session survives except its commits.";
  }
  const handoff = comments[last]!;
  const since = comments.slice(last + 1);
  const kind = handoff.body.startsWith(BLOCKED_COMMENT) ? "stopped as blocked" : "was handed to a human";
  const parts = [
    `An earlier run ${kind}, and a person has since put \`${gh.LABEL.ready}\` back. This is a new session. The handoff comment:`,
    quote(handoff.body),
    "### Comments since the handoff",
  ];
  if (since.length === 0) parts.push("None.");
  for (const c of since) parts.push(`**${c.author.login}**, ${c.createdAt}:`, quote(c.body));
  return parts.join("\n\n");
}

async function openPrPart(branch: string): Promise<string> {
  const pr = await gh.findOpenPr(branch);
  if (!pr) return "None.";
  const status = await gh.prStatus(pr);
  const verdict = gh.checksVerdict(status.statusCheckRollup);
  const lines = [`#${pr}, CI ${verdict}${status.mergeable === "CONFLICTING" ? ", conflicting with `main`" : ""}.`];
  if (verdict === "failed") lines.push("The end of the failed jobs' logs:", fence(await gh.failedLog(status.headRefOid, CI_EXCERPT_LINES)));
  lines.push("Your commits are pushed to this PR; don't open another.");
  return lines.join("\n\n");
}

function mergePart(merge: MergeResult): string {
  switch (merge.kind) {
    case "up-to-date":
      return "Clean: the branch already contains the current `origin/main`.";
    case "merged":
      return "Clean: the orchestrator merged the current `origin/main` into the branch and reinstalled dependencies.";
    case "conflict":
      return [
        "Not clean. The orchestrator didn't complete the merge, so the branch is as the earlier attempt left it. Run `git merge origin/main` yourself, resolve the conflicts, then `pnpm install --frozen-lockfile`.",
        merge.files.length ? merge.files.map((f) => `- \`${f}\``).join("\n") : `No conflicting files were listed. Git said:\n\n${fence(merge.message)}`,
      ].join("\n\n");
  }
}

/**
 * Write .sandcastle/context/rerun.md for a session starting on a branch that is
 * ahead of origin/main, after updating the branch from main.
 * `sameClaim`: the session id is known, so this is the same claim restarting.
 */
export async function prepareRerun(sandbox: Sandbox, n: number, login: string, sameClaim: boolean): Promise<MergeResult> {
  // The caller has just fetched origin/main to count the commits ahead.
  const commits = (await gitIn(sandbox, ["log", "origin/main..HEAD"])).stdout.trim();
  const merge = await updateFromMain(sandbox);
  const doc = [
    `# Ticket #${n} is running again`,
    "## Why",
    await whyRunning(n, login, sameClaim),
    "## Commits already on the branch",
    "`git log origin/main..HEAD` before the merge below:",
    fence(commits),
    "## Merge with `origin/main`",
    mergePart(merge),
    "## Open PR",
    await openPrPart(sandbox.branch),
  ];
  writeFileSync(join(sandbox.worktreePath, ".sandcastle", "context", "rerun.md"), `${doc.join("\n\n")}\n`);
  return merge;
}

const quote = (text: string) => text.split("\n").map((l) => `> ${l}`).join("\n");

function fence(text: string): string {
  const ticks = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${ticks}text\n${text}\n${ticks}`;
}
