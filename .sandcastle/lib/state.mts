import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Local memory that GitHub can't hold: session ids and how far each ticket got.
// GitHub stays the source of truth for claims, PRs and labels.

export type Phase = "implement" | "retro" | "pr" | "monitor" | "done";

export interface TicketState {
  phase: Phase;
  sessionId?: string;
  /** CI-fix and merge turns used so far (limit 2). A resume turn isn't one. */
  attempts: number;
  /** One line per fix turn, for the retro follow-up. */
  fixLog: string[];
  blockedQuestion?: string;
  retroIssue?: number;
  /** The retro turn ran and reported nothing, so no issue was filed. */
  retroNoFindings?: boolean;
  /** Follow-ups the executor reported in <followup> tags and the orchestrator filed, so a restart doesn't file one twice. */
  followups?: { title: string; issue: number }[];
  pr?: number;
  prOpenedAt?: string;
  outcome?: "merged" | "human" | "blocked" | "closed";
}

const FILE = join(import.meta.dirname, "..", "state.json");

const tickets: Record<string, TicketState> = existsSync(FILE)
  ? (JSON.parse(readFileSync(FILE, "utf8")) as Record<string, TicketState>)
  : {};

function save(): void {
  writeFileSync(`${FILE}.tmp`, JSON.stringify(tickets, null, 2));
  renameSync(`${FILE}.tmp`, FILE);
}

export function get(n: number): TicketState | undefined {
  return tickets[n];
}

export function start(n: number): TicketState {
  tickets[n] = { phase: "implement", attempts: 0, fixLog: [] };
  save();
  return tickets[n];
}

export function update(n: number, patch: Partial<TicketState>): TicketState {
  const current = tickets[n];
  if (!current) throw new Error(`no state for #${n}`);
  tickets[n] = { ...current, ...patch };
  save();
  return tickets[n];
}

/** Tickets started but not finished, e.g. after a crash. */
export function unfinished(): number[] {
  return Object.entries(tickets)
    .filter(([, t]) => t.phase !== "done")
    .map(([n]) => Number(n));
}
