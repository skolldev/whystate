import { sh } from "./shell.mts";

// Every GitHub write in the flow goes through this file, on the host (ADR 0026).

async function gh(args: string[], input?: string): Promise<string> {
  return (await sh("gh", args, { input })).stdout;
}

async function ghJson<T>(args: string[]): Promise<T> {
  return JSON.parse(await gh(args)) as T;
}

/** gh api, returning undefined on 404. */
async function ghApiMaybe<T>(path: string): Promise<T | undefined> {
  const r = await sh("gh", ["api", path], { allowFailure: true });
  if (r.code !== 0) {
    if (/HTTP 404|Not Found/i.test(r.stderr + r.stdout)) return undefined;
    throw new Error(`gh api ${path} failed: ${r.stderr}`);
  }
  return JSON.parse(r.stdout) as T;
}

export interface IssueRef {
  number: number;
  title: string;
  body: string;
  state?: string;
}

export const LABEL = {
  ready: "ready-for-agent",
  human: "ready-for-human",
  info: "needs-info",
  triage: "needs-triage",
  retro: "retro",
  agent: "agent",
} as const;

export async function me(): Promise<string> {
  return (await gh(["api", "user", "--jq", ".login"])).trim();
}

/**
 * Workable tickets: open, ready-for-agent, unassigned, no open native blockers,
 * no sub-issues (spec parents). Oldest first.
 */
export async function workableTickets(): Promise<IssueRef[]> {
  const listed = await ghJson<(IssueRef & { assignees: unknown[] })[]>([
    "issue", "list", "--state", "open", "--label", LABEL.ready,
    "--limit", "200", "--json", "number,title,body,assignees",
  ]);
  const workable: IssueRef[] = [];
  for (const issue of listed.filter((i) => i.assignees.length === 0)) {
    const full = await ghJson<{
      issue_dependencies_summary?: { blocked_by: number };
      sub_issues_summary?: { total: number };
    }>(["api", `repos/{owner}/{repo}/issues/${issue.number}`]);
    if ((full.issue_dependencies_summary?.blocked_by ?? 0) > 0) continue;
    if ((full.sub_issues_summary?.total ?? 0) > 0) continue;
    workable.push({ number: issue.number, title: issue.title, body: issue.body });
  }
  return workable.sort((a, b) => a.number - b.number);
}

/** Tickets the flow claimed (ready-for-agent and assigned to us). */
export async function claimedTickets(login: string): Promise<number[]> {
  const listed = await ghJson<{ number: number }[]>([
    "issue", "list", "--state", "open", "--label", LABEL.ready,
    "--assignee", login, "--limit", "200", "--json", "number",
  ]);
  return listed.map((i) => i.number);
}

export async function getIssue(n: number): Promise<IssueRef> {
  return ghJson<IssueRef>(["issue", "view", String(n), "--json", "number,title,body,state"]);
}

export async function getParent(n: number): Promise<IssueRef | undefined> {
  return ghApiMaybe<IssueRef>(`repos/{owner}/{repo}/issues/${n}/parent`);
}

export async function getBlockers(n: number): Promise<IssueRef[]> {
  return (await ghApiMaybe<IssueRef[]>(`repos/{owner}/{repo}/issues/${n}/dependencies/blocked_by`)) ?? [];
}

export interface IssueComment {
  author: { login: string };
  body: string;
  createdAt: string;
}

/** A ticket's comments, oldest first. */
export async function comments(n: number): Promise<IssueComment[]> {
  return (await ghJson<{ comments: IssueComment[] }>(["issue", "view", String(n), "--json", "comments"])).comments;
}

export async function claim(n: number): Promise<void> {
  await gh(["issue", "edit", String(n), "--add-assignee", "@me"]);
}

export async function unassign(n: number): Promise<void> {
  await gh(["issue", "edit", String(n), "--remove-assignee", "@me"]);
}

export async function relabel(n: number, remove: string, add: string): Promise<void> {
  await gh(["issue", "edit", String(n), "--remove-label", remove, "--add-label", add]);
}

export async function comment(n: number, body: string): Promise<void> {
  await gh(["issue", "comment", String(n), "--body-file", "-"], body);
}

/** Create an issue and return its number. */
export async function createIssue(title: string, body: string, labels: string[]): Promise<number> {
  const args = ["issue", "create", "--title", title, "--body-file", "-"];
  for (const l of labels) args.push("--label", l);
  const url = (await gh(args, body)).trim();
  return Number(url.split("/").pop());
}

export async function openPr(branch: string, title: string, body: string): Promise<number> {
  const url = (
    await gh(["pr", "create", "--head", branch, "--base", "main", "--title", title,
      "--label", LABEL.agent, "--body-file", "-"], body)
  ).trim();
  return Number(url.split("/").pop());
}

export async function findOpenPr(branch: string): Promise<number | undefined> {
  const prs = await ghJson<{ number: number }[]>([
    "pr", "list", "--head", branch, "--state", "open", "--json", "number",
  ]);
  return prs[0]?.number;
}

export interface Check {
  name?: string;
  context?: string;
  status?: string; // CheckRun: QUEUED | IN_PROGRESS | COMPLETED
  conclusion?: string; // CheckRun: SUCCESS | FAILURE | ...
  state?: string; // StatusContext: SUCCESS | FAILURE | PENDING | ERROR
}

export interface PrStatus {
  state: "OPEN" | "CLOSED" | "MERGED";
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** BEHIND: main has moved, and branch protection only merges up-to-date branches. */
  mergeStateStatus: "BEHIND" | "BLOCKED" | "CLEAN" | "DIRTY" | "DRAFT" | "HAS_HOOKS" | "UNKNOWN" | "UNSTABLE";
  headRefOid: string;
  statusCheckRollup: Check[];
}

export async function prStatus(pr: number): Promise<PrStatus> {
  return ghJson<PrStatus>([
    "pr", "view", String(pr), "--json", "state,mergeable,mergeStateStatus,headRefOid,statusCheckRollup",
  ]);
}

export type ChecksVerdict = "none" | "pending" | "failed" | "green";

export function checksVerdict(checks: Check[]): ChecksVerdict {
  if (checks.length === 0) return "none";
  const results = checks.map((c) => {
    if (c.state) return c.state === "PENDING" || c.state === "EXPECTED" ? "PENDING" : c.state;
    return c.status === "COMPLETED" ? (c.conclusion ?? "PENDING") : "PENDING";
  });
  if (results.some((r) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(r))) return "failed";
  if (results.some((r) => r === "PENDING")) return "pending";
  return "green";
}

/** The tail of the failed jobs' logs for the latest run on a commit. */
export async function failedLog(headSha: string, tailLines = 300): Promise<string> {
  const runs = await ghJson<{ databaseId: number; conclusion: string }[]>([
    "run", "list", "--commit", headSha, "--json", "databaseId,conclusion", "--limit", "20",
  ]);
  const failed = runs.filter((r) => r.conclusion === "failure");
  if (failed.length === 0) return "(no failed workflow run found for this commit; see the PR's checks)";
  const parts: string[] = [];
  for (const run of failed) {
    const r = await sh("gh", ["run", "view", String(run.databaseId), "--log-failed"], { allowFailure: true });
    parts.push(r.stdout.split("\n").slice(-tailLines).join("\n"));
  }
  return parts.join("\n---\n");
}

export async function squashMerge(pr: number): Promise<void> {
  await gh(["pr", "merge", String(pr), "--squash"]);
}

export type MainVerdict = "green" | "red" | "pending" | "unknown";

/** CI state of the newest push to main. */
export async function mainStatus(): Promise<{ verdict: MainVerdict; sha?: string }> {
  const runs = await ghJson<{ status: string; conclusion: string; headSha: string }[]>([
    "run", "list", "--branch", "main", "--event", "push", "--limit", "10",
    "--json", "status,conclusion,headSha",
  ]);
  const sha = runs[0]?.headSha;
  if (!sha) return { verdict: "unknown" };
  const forSha = runs.filter((r) => r.headSha === sha);
  if (forSha.some((r) => r.status !== "completed")) return { verdict: "pending", sha };
  if (forSha.some((r) => r.conclusion === "failure")) return { verdict: "red", sha };
  return { verdict: "green", sha };
}
