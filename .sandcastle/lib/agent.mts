import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeCode, type Sandbox } from "@ai-hero/sandcastle";
import type { z } from "zod";
import { log, sleep } from "./shell.mts";

export const TURN_TIMEOUT_MS = 60 * 60_000;
const IDLE_TIMEOUT_S = 15 * 60;
const USAGE_LIMIT_WAIT_MS = 30 * 60_000;

const agent = claudeCode("opus");

export function prompt(name: string, args: Record<string, string | number> = {}): string {
  const text = readFileSync(join(import.meta.dirname, "..", "prompts", `${name}.md`), "utf8");
  return text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (!(key in args)) throw new Error(`prompt ${name}: missing {{${key}}}`);
    return String(args[key]);
  });
}

let pausedUntil = 0;

export function isPaused(): boolean {
  return Date.now() < pausedUntil;
}

export async function waitWhilePaused(): Promise<void> {
  while (isPaused()) await sleep(Math.min(60_000, pausedUntil - Date.now()));
}

const USAGE_LIMIT = /usage limit|hit your limit|limit reached|rate.?limit|resets? (at|in) /i;

function pauseForUsageLimit(scope: string): void {
  pausedUntil = Math.max(pausedUntil, Date.now() + USAGE_LIMIT_WAIT_MS);
  log(scope, `usage limit hit; pausing all agent work until ${new Date(pausedUntil).toISOString()}`);
}

export interface Session {
  scope: string;
  sandbox: Sandbox;
  logDir: string;
  sessionId?: string;
  onSessionId: (id: string) => void;
}

const CONTINUE = "You were interrupted by a usage limit. Continue exactly where you left off.";

export async function turn(s: Session, name: string, text: string): Promise<string> {
  let next = text;
  for (;;) {
    await waitWhilePaused();
    log(s.scope, `turn: ${name}`);
    let stdout: string;
    try {
      const result = await s.sandbox.run({
        agent,
        prompt: next,
        name: `${s.scope}:${name}`,
        resumeSession: s.sessionId,
        idleTimeoutSeconds: IDLE_TIMEOUT_S,
        signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
        logging: { type: "file", path: join(s.logDir, `${name}-${Date.now()}.log`) },
      });
      const id = result.iterations.at(-1)?.sessionId;
      if (id && id !== s.sessionId) {
        s.sessionId = id;
        s.onSessionId(id);
      }
      stdout = result.stdout;
    } catch (error) {
      if (USAGE_LIMIT.test(String(error))) {
        pauseForUsageLimit(s.scope);
        if (s.sessionId) next = CONTINUE;
        continue;
      }
      throw error;
    }
    if (USAGE_LIMIT.test(stdout.slice(-2000)) && stdout.trim().length < 2000) {
      pauseForUsageLimit(s.scope);
      if (s.sessionId) next = CONTINUE;
      continue;
    }
    return stdout;
  }
}

export function lastTag(text: string, tag: string): string | undefined {
  return allTags(text, tag).at(-1);
}

export function allTags(text: string, tag: string): string[] {
  return [...text.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]!.trim());
}

export function parseJson<T>(raw: string, schema: z.ZodType<T>): T {
  const unfenced = raw.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
  return schema.parse(JSON.parse(unfenced));
}

function parseTag<T>(stdout: string, tag: string, schema: z.ZodType<T>): T {
  const raw = lastTag(stdout, tag);
  if (raw === undefined) throw new Error(`no <${tag}> tag in the output`);
  return parseJson(raw, schema);
}

export async function structuredTurn<T>(
  s: Session,
  name: string,
  text: string,
  tag: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const stdout = await turn(s, name, text);
  try {
    return parseTag(stdout, tag, schema);
  } catch (error) {
    const fix = `Your <${tag}> output was invalid: ${String(error)}. Print only a corrected <${tag}>...</${tag}> block, with valid JSON, and nothing else.`;
    return parseTag(await turn(s, `${name}-retry`, fix), tag, schema);
  }
}
