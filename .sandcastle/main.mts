// Orchestrator for the autonomous agent flow. See docs/agents/orchestrator.md and ADR 0026.
//
//   node .sandcastle/main.mts [--cap 3] [--only 2,5]
//
// Picks workable tickets, runs one Claude Code session per ticket in a bwrap
// sandbox (implement or resume -> retro -> PR text -> fixes), does every GitHub
// write on the host, and squash-merges PRs whose CI is green. Agent branches are
// updated by merging origin/main, never by rebasing, and pushed without force.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createSandbox, type Sandbox } from "@ai-hero/sandcastle";
import { z } from "zod";
import { allTags, isPaused, lastTag, parseJson, prompt, structuredTurn, turn, type Session } from "./lib/agent.mts";
import * as gh from "./lib/github.mts";
import { BLOCKED_COMMENT, containsMain, HANDOFF_COMMENT, prepareRerun, updateFromMain } from "./lib/rerun.mts";
import { hooks, sandboxProvider } from "./lib/sandbox.mts";
import { log, sh, sleep } from "./lib/shell.mts";
import * as state from "./lib/state.mts";

const { values: flags } = parseArgs({
  options: {
    cap: { type: "string", default: "3" },
    only: { type: "string" },
  },
});
const CAP = Number(flags.cap);
const ONLY = flags.only ? new Set(flags.only.split(",").map(Number)) : undefined;

const POLL_MS = 60_000;
const MAX_ATTEMPTS = 2;
const NO_CHECKS_GRACE_MS = 15 * 60_000;
const REPO = join(import.meta.dirname, "..");
const LOGS = join(import.meta.dirname, "logs");

const RetroSchema = z.object({ title: z.string().min(1), body: z.string().min(1) });
// A finished run may report nothing, so smooth runs don't file filler issues.
const RetroOrNoneSchema = z.union([z.object({ findings: z.literal(false) }), RetroSchema]);
const NO_FINDINGS_ALLOWED = `If the session went smoothly and nothing in it is worth a person's time, print exactly <retro>{"findings": false}</retro> instead. Don't invent candidates to fill a retro.`;
const NO_FINDINGS_REFUSED = "This run didn't finish, so a retro is required: explain what got in the way.";
const PrSchema = z.object({ title: z.string().min(1), body: z.string().min(1) });
// A problem the executor found outside its ticket's scope, for a person to triage.
// A title of only dots is rules.md's template echoed back, not a report.
const FollowupSchema = z.object({ title: z.string().min(1).refine((t) => !/^[.\s…]*$/.test(t), "placeholder title"), body: z.string().min(1) });
const MAX_FOLLOWUPS = 3;

const branchFor = (n: number) => `agent/issue-${n}`;
const git = (...args: string[]) => sh("git", args, { cwd: REPO });

// ---------------------------------------------------------------------------
// Shared state across tickets
// ---------------------------------------------------------------------------

const inFlight = new Map<number, Promise<void>>();
const summary = { merged: [] as number[], human: [] as number[], blocked: [] as number[], retros: [] as number[], noFindings: [] as number[], followups: [] as number[] };
let mainRed = false;
let mainRedIssue: number | undefined;
let mergeQueue: Promise<unknown> = Promise.resolve();
/** The orchestrator's GitHub login, set at start. */
let login = "";

// Finished tickets' sandboxes, waiting to be closed. Sandcastle fixes a sandbox's
// bwrap mounts when it creates it, and they include every other worktree's admin
// dir under .git/worktrees/. Closing a sandbox removes its worktree, which breaks
// the next run of every other open sandbox ("bwrap: Can't find source path").
// So sandboxes are closed only from the main loop, when no ticket is in flight.
const parked = new Map<number, Sandbox>();

async function closeParked(): Promise<void> {
  if (inFlight.size > 0) return;
  for (const [n, sandbox] of parked) {
    parked.delete(n);
    await sandbox.close().catch((e: unknown) => log(`#${n}`, `sandbox close failed: ${String(e)}`));
  }
}

/** Merges happen one at a time, in the order PRs turn green. */
function serialMerge<T>(fn: () => Promise<T>): Promise<T> {
  const next = mergeQueue.then(fn, fn);
  mergeQueue = next.catch(() => undefined);
  return next;
}

class Handoff extends Error {}
class Blocked extends Error {}

// ---------------------------------------------------------------------------
// One ticket, start to finish
// ---------------------------------------------------------------------------

async function writeContext(sandbox: Sandbox, n: number): Promise<void> {
  const issue = await gh.getIssue(n);
  const parent = await gh.getParent(n);
  const blockers = await gh.getBlockers(n);
  const dir = join(sandbox.worktreePath, ".sandcastle", "context");
  mkdirSync(dir, { recursive: true });
  const doc = (i: gh.IssueRef) => `# #${i.number}: ${i.title}\n\n${i.body}\n`;
  writeFileSync(join(dir, "issue.md"), doc(issue));
  writeFileSync(join(dir, "spec.md"), parent ? doc(parent) : "No parent spec.\n");
  writeFileSync(
    join(dir, "blockers.md"),
    blockers.length ? blockers.map(doc).join("\n---\n\n") : "No blockers.\n",
  );
  // A reused worktree may hold one from an earlier run; only a resume writes it.
  rmSync(join(dir, "rerun.md"), { force: true });
}

async function pushBranch(branch: string): Promise<void> {
  // Never forced: branches only ever gain commits, and PRs are squash-merged.
  await git("push", "-u", "origin", branch);
}

/**
 * A branch pushed by an earlier run but gone locally (e.g. state.json and the
 * worktree were cleaned up) is recreated from origin, so the run resumes it
 * rather than starting a new branch that can't be pushed without force.
 */
async function restoreBranchFromOrigin(branch: string): Promise<void> {
  const local = await sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: REPO, allowFailure: true });
  if (local.code === 0) return;
  const fetched = await sh("git", ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { cwd: REPO, allowFailure: true });
  if (fetched.code === 0) await git("branch", branch, `origin/${branch}`);
}

async function commitsAhead(branch: string): Promise<number> {
  await git("fetch", "origin", "main");
  return Number((await git("rev-list", "--count", `origin/main..${branch}`)).stdout.trim());
}

async function runTicket(n: number): Promise<void> {
  const scope = `#${n}`;
  const branch = branchFor(n);
  const st = () => state.get(n)!;
  const logDir = join(LOGS, `issue-${n}`);
  mkdirSync(logDir, { recursive: true });

  await git("fetch", "origin", "main");
  await restoreBranchFromOrigin(branch);
  const sandbox = await createSandbox({
    branch,
    baseBranch: "origin/main",
    sandbox: sandboxProvider(),
    hooks,
    cwd: REPO,
  });
  const session: Session = {
    scope,
    sandbox,
    logDir,
    sessionId: st().sessionId,
    onSessionId: (id) => state.update(n, { sessionId: id }),
  };

  const createRetroIssue = async (title: string, body: string) => {
    const links = [`Ticket: #${n}`];
    if (st().pr) links.push(`PR: #${st().pr}`);
    if (st().blockedQuestion) links.push(`Blocked on: ${st().blockedQuestion}`);
    const issue = await gh.createIssue(`Retro: #${n} ${title}`, `${links.join("\n")}\n\n${body}`, [gh.LABEL.triage, gh.LABEL.retro]);
    state.update(n, { retroIssue: issue });
    summary.retros.push(issue);
    log(scope, `retro filed as #${issue}`);
  };

  /**
   * Files each <followup> tag in an implement, resume, merge or fix turn's output as
   * a needs-triage issue linking the ticket. A follow-up never fails the ticket: a
   * malformed tag, one past the cap, or a failed filing is logged and skipped.
   */
  const fileFollowups = async (out: string) => {
    for (const raw of allTags(out, "followup")) {
      let followup: z.infer<typeof FollowupSchema>;
      try {
        followup = parseJson(raw, FollowupSchema);
      } catch (error) {
        log(scope, `follow-up skipped, malformed <followup> tag: ${String(error)}\n${raw}`);
        continue;
      }
      const filed = st().followups ?? [];
      const before = filed.find((f) => f.title === followup.title);
      if (before) {
        log(scope, `follow-up already filed as #${before.issue}: ${followup.title}`);
        continue;
      }
      if (filed.length >= MAX_FOLLOWUPS) {
        log(scope, `follow-up not filed, already ${MAX_FOLLOWUPS} for this ticket: ${followup.title}\n${followup.body}`);
        continue;
      }
      const found = `Found while working on #${n}${st().pr ? ` (PR #${st().pr})` : ""}.`;
      try {
        const issue = await gh.createIssue(followup.title, `${found}\n\n${followup.body}`, [gh.LABEL.triage]);
        state.update(n, { followups: [...filed, { title: followup.title, issue }] });
        summary.followups.push(issue);
        log(scope, `follow-up filed as #${issue}: ${followup.title}`);
      } catch (error) {
        log(scope, `follow-up not filed, creating the issue failed: ${String(error)}\n${followup.title}\n${followup.body}`);
      }
    }
  };

  /** A turn where the executor works on the branch: files its follow-ups and returns its <blocked> question, if any. */
  const executorTurn = async (name: string, text: string): Promise<string | undefined> => {
    const out = await turn(session, name, text);
    await fileFollowups(out);
    return lastTag(out, "blocked");
  };

  /**
   * `finished`: the run got as far as the PR, so the retro may report no findings.
   * A run that fails after a retro with no findings gets a second, required retro.
   */
  const fileRetro = async (outcome: string, finished: boolean) => {
    if (st().retroIssue || (finished && st().retroNoFindings) || !session.sessionId) return;
    const text = prompt("retro", { OUTCOME: outcome, NO_FINDINGS: finished ? NO_FINDINGS_ALLOWED : NO_FINDINGS_REFUSED });
    const retro = await structuredTurn(session, "retro", text, "retro", finished ? RetroOrNoneSchema : RetroSchema);
    if ("findings" in retro) {
      state.update(n, { retroNoFindings: true });
      summary.noFindings.push(n);
      log(scope, "retro: no findings, nothing filed");
      return;
    }
    await createRetroIssue(retro.title, retro.body);
  };

  const followUp = async (outcome: string) => {
    if (!st().fixLog.length || !session.sessionId) return;
    const out = await turn(session, "retro-followup", prompt("retro-followup", {
      OUTCOME: outcome,
      FIXES: st().fixLog.map((f) => `- ${f}`).join("\n"),
    }));
    const text = lastTag(out, "after-pr");
    if (!text) return;
    const heading = `**After the PR** (#${st().pr}, ${outcome})\n\n${text}`;
    // The retro found nothing, but the PR still needed fixes: those lessons get their own issue.
    if (st().retroIssue) await gh.comment(st().retroIssue!, heading);
    else await createRetroIssue("trouble after the PR", heading);
  };

  const fixTurn = async (kind: "ci" | "merge", promptText: string) => {
    if (st().attempts >= MAX_ATTEMPTS) throw new Handoff(`still failing after ${MAX_ATTEMPTS} fix attempts (last: ${kind})`);
    state.update(n, { attempts: st().attempts + 1 });
    await git("fetch", "origin", "main");
    const blocked = await executorTurn(`fix-${kind}`, promptText);
    if (blocked) {
      state.update(n, { blockedQuestion: blocked });
      throw new Handoff(`blocked during ${kind} fix: ${blocked}`);
    }
    state.update(n, { fixLog: [...st().fixLog, `${kind === "ci" ? "CI fix" : "merge of main"} (attempt ${st().attempts})`] });
    await pushBranch(branch);
  };

  // A PR that is only behind main (no conflicts) has origin/main merged in on the
  // host, with no agent turn, so it doesn't use up a fix attempt. CI then reruns on
  // the new head. Returns false if the merge hit conflicts after all; the caller
  // falls back to a merge turn.
  const catchUp = async (): Promise<boolean> => {
    const merge = await updateFromMain(sandbox);
    if (merge.kind === "conflict") return false;
    await pushBranch(branch);
    log(scope, `PR #${st().pr} was behind main; merged origin/main (${merge.kind}) and pushed`);
    return true;
  };

  /**
   * Right before the PR turn: merge origin/main into the branch. On a conflict the
   * session merges it (not a fix attempt). Returns extra text for the PR prompt.
   */
  const updateBeforePr = async (): Promise<string> => {
    const merge = await updateFromMain(sandbox);
    log(scope, `merge of origin/main before the PR: ${merge.kind}`);
    if (merge.kind === "conflict") {
      const blocked = await executorTurn("merge", prompt("merge"));
      if (blocked) {
        state.update(n, { blockedQuestion: blocked });
        throw new Handoff(`blocked while merging origin/main before the PR: ${blocked}`);
      }
    }
    if (!(await containsMain(sandbox))) throw new Handoff("the branch still doesn't contain origin/main after merging it");
    return merge.kind === "merged"
      ? " The orchestrator has just merged the current `origin/main` into the branch, which brought in new commits, and reinstalled dependencies. Before writing the PR text, run `pnpm check` again, and fix and commit anything it finds."
      : "";
  };

  try {
    await writeContext(sandbox, n);

    if (st().phase === "implement") {
      const args = { NUMBER: n, TITLE: (await gh.getIssue(n)).title, BRANCH: branch, RULES: prompt("rules", { BRANCH: branch }) };
      // The branch has work from an earlier attempt: update it and resume, don't start over.
      const resuming = (await commitsAhead(branch)) > 0;
      if (resuming) {
        const merge = await prepareRerun(sandbox, n, login, session.sessionId !== undefined);
        log(scope, `resuming a branch with commits; merge of origin/main: ${merge.kind}`);
      }
      const blocked = await executorTurn(resuming ? "resume" : "implement", prompt(resuming ? "resume" : "implement", args));
      if (blocked) state.update(n, { blockedQuestion: blocked });
      state.update(n, { phase: "retro" });
    }

    if (st().phase === "retro") {
      const q = st().blockedQuestion;
      await fileRetro(q ? `you stopped as blocked: ${q}` : "the work is finished and committed; the PR comes next", !q);
      if (q) throw new Blocked(q);
      state.update(n, { phase: "pr" });
    }

    if (st().phase === "pr") {
      if ((await commitsAhead(branch)) === 0) throw new Handoff("the session finished without any commits");
      const update = await updateBeforePr();
      let pr = await gh.findOpenPr(branch);
      if (pr) {
        await pushBranch(branch); // a resumed run's commits go to the PR it already has
      } else {
        const text = await structuredTurn(session, "pr", prompt("pr", { BRANCH: branch, NUMBER: n, UPDATE: update }), "pr", PrSchema);
        await pushBranch(branch);
        const footer = `\n\nCloses #${n}${st().retroIssue ? `\nRetro: #${st().retroIssue}` : ""}`;
        pr = await gh.openPr(branch, text.title, text.body + footer);
      }
      state.update(n, { phase: "monitor", pr, prOpenedAt: new Date().toISOString() });
      log(scope, `PR #${pr} open`);
    }

    // Watch the PR until it merges or needs a human.
    while (st().phase === "monitor") {
      await sleep(POLL_MS);
      const pr = st().pr!;
      const status = await gh.prStatus(pr);
      if (status.state === "MERGED") break;
      if (status.state === "CLOSED") {
        state.update(n, { phase: "done", outcome: "closed" });
        log(scope, `PR #${pr} was closed by someone; stopping`);
        return;
      }
      if (status.mergeable === "CONFLICTING") {
        await fixTurn("merge", prompt("merge"));
        continue;
      }
      if (status.mergeStateStatus === "BEHIND") {
        if (!(await catchUp())) await fixTurn("merge", prompt("merge"));
        continue;
      }
      const verdict = gh.checksVerdict(status.statusCheckRollup);
      if (verdict === "pending" || status.mergeable === "UNKNOWN") continue;
      if (verdict === "none") {
        if (Date.now() - Date.parse(st().prOpenedAt!) > NO_CHECKS_GRACE_MS) throw new Handoff("no CI checks ran on the PR; never merging without them");
        continue;
      }
      if (verdict === "failed") {
        await fixTurn("ci", prompt("fix-ci", { LOG: await gh.failedLog(status.headRefOid) }));
        continue;
      }
      if (mainRed) continue; // green, but main is broken: hold
      await serialMerge(async () => {
        const fresh = await gh.prStatus(pr);
        // Another PR may have merged while this one waited in the queue: if this one
        // is now behind, the next poll catches it up instead.
        if (fresh.headRefOid !== status.headRefOid || fresh.state !== "OPEN" || fresh.mergeStateStatus === "BEHIND") return;
        await gh.squashMerge(pr);
        log(scope, `merged PR #${pr}`);
      });
    }

    state.update(n, { phase: "done", outcome: "merged" });
    summary.merged.push(n);
    await sh("git", ["push", "origin", "--delete", branch], { cwd: REPO, allowFailure: true });
    await followUp("merged");
  } catch (error) {
    if (error instanceof Blocked) {
      await gh.comment(n, `${BLOCKED_COMMENT}:\n\n> ${error.message}\n\nAnswer here, then put \`${gh.LABEL.ready}\` back.${st().retroIssue ? ` Retro: #${st().retroIssue}` : ""}`);
      await gh.relabel(n, gh.LABEL.ready, gh.LABEL.info);
      await gh.unassign(n);
      state.update(n, { phase: "done", outcome: "blocked" });
      summary.blocked.push(n);
      log(scope, `blocked: ${error.message}`);
      return;
    }
    const reason = error instanceof Handoff ? error.message : `the run failed: ${String(error)}`;
    log(scope, `handing off: ${reason}`);
    try {
      await fileRetro(`the run failed and goes to a human: ${reason}`, false);
      await followUp("handed to a human");
    } catch (retroError) {
      log(scope, `retro after failure also failed: ${String(retroError)}`);
    }
    const prLine = st().pr ? `\n\nPR: #${st().pr} (left open)` : "";
    await gh.comment(n, `${HANDOFF_COMMENT}: ${reason}${prLine}${st().retroIssue ? `\nRetro: #${st().retroIssue}` : ""}`);
    await gh.relabel(n, gh.LABEL.ready, gh.LABEL.human);
    await gh.unassign(n);
    state.update(n, { phase: "done", outcome: "human" });
    summary.human.push(n);
  } finally {
    parked.set(n, sandbox);
  }
}

function launch(n: number): void {
  // A parked worktree for this ticket is reused by createSandbox, so it must not be removed later.
  parked.delete(n);
  const job = runTicket(n)
    .catch((e: unknown) => log(`#${n}`, `orchestrator error: ${String(e)}`))
    .finally(() => inFlight.delete(n));
  inFlight.set(n, job);
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

async function checkMain(): Promise<void> {
  const { verdict, sha } = await gh.mainStatus();
  if (verdict === "red" && !mainRed) {
    mainRed = true;
    const recent = summary.merged.map((n) => `#${n}`).join(", ") || "none this run";
    mainRedIssue = await gh.createIssue(
      `main is red at ${sha?.slice(0, 7)}`,
      `CI failed on \`main\` at ${sha}. The orchestrator has stopped starting tickets and is holding merges.\n\nTickets merged this run: ${recent}`,
      [gh.LABEL.triage],
    );
    log("main", `CI red at ${sha}; filed #${mainRedIssue}, holding`);
  } else if (verdict === "green" && mainRed) {
    mainRed = false;
    log("main", "CI green again; resuming");
  }
}

async function recover(): Promise<void> {
  const claimed = await gh.claimedTickets(login);
  for (const n of claimed) {
    const st = state.get(n);
    if (st && st.phase !== "done") {
      log(`#${n}`, `resuming from phase ${st.phase}`);
      launch(n);
    } else {
      // When claimed again, it resumes from whatever its branch already holds.
      log(`#${n}`, "claimed but no local state; unassigning so it is claimed again");
      await gh.unassign(n);
    }
  }
}

async function main(): Promise<void> {
  login = await gh.me();
  log("start", `cap ${CAP}${ONLY ? `, only ${[...ONLY].join(",")}` : ""}`);
  await recover();

  for (;;) {
    await checkMain();
    // Before any launch below, so no new sandbox sees a worktree that is being removed.
    await closeParked();
    let workable: gh.IssueRef[] = [];
    if (!mainRed) {
      workable = (await gh.workableTickets()).filter((t) => !inFlight.has(t.number) && (!ONLY || ONLY.has(t.number)));
      while (!isPaused() && inFlight.size < CAP && workable.length > 0) {
        const ticket = workable.shift()!;
        await gh.claim(ticket.number);
        state.start(ticket.number);
        log(`#${ticket.number}`, `claimed: ${ticket.title}`);
        launch(ticket.number);
      }
    }
    if (inFlight.size === 0 && workable.length === 0) break;
    await sleep(POLL_MS);
  }
  await closeParked();

  console.log("\n=== Done ===");
  console.log(`Merged:            ${summary.merged.map((n) => `#${n}`).join(", ") || "none"}`);
  console.log(`To a human:        ${summary.human.map((n) => `#${n}`).join(", ") || "none"}`);
  console.log(`Blocked:           ${summary.blocked.map((n) => `#${n}`).join(", ") || "none"}`);
  console.log(`Retro issues:      ${summary.retros.map((n) => `#${n}`).join(", ") || "none"}`);
  console.log(`No-finding retros: ${summary.noFindings.map((n) => `#${n}`).join(", ") || "none"}`);
  console.log(`Follow-up issues:  ${summary.followups.map((n) => `#${n}`).join(", ") || "none"}`);
  if (mainRed) console.log(`main is red:       #${mainRedIssue}`);
}

await main();
