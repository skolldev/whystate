import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Phase = "implement" | "retro" | "pr" | "monitor" | "done";

export interface TicketState {
  phase: Phase;
  sessionId?: string;
  attempts: number;
  fixLog: string[];
  blockedQuestion?: string;
  retroIssue?: number;
  retroNoFindings?: boolean;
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

export function unfinished(): number[] {
  return Object.entries(tickets)
    .filter(([, t]) => t.phase !== "done")
    .map(([n]) => Number(n));
}
