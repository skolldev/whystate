import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach } from 'vitest';

/**
 * The `whystate` CLI, run from its TypeScript source. `--conditions=source`
 * makes workspace packages resolve to their sources too, so no build is needed.
 */
const cli = [process.execPath, '--conditions=source', join(import.meta.dirname, '..', 'src', 'cli.ts')] as const;

/**
 * The checked-in fixtures, exports written by the generator in
 * `packages/ngx-whystate/src/fixtures/generate.ts` (`pnpm fixtures`):
 * - `shop`: the whole log of a session with a `cart` store whose state has
 *   arrays, nested objects, a Date, a Map, Sets, `null` and `NaN`, changed with
 *   every cause confidence, and two `note` instances, the first destroyed.
 * - `capped`: a `cart` whose log has dropped its oldest entries to the cap.
 * - `large`: a `catalog` whose state is over the response cap: `products`
 *   (40 products, set by an NgRx event with them as payload, then by a method
 *   with them as argument, then renamed one), `notes` (one long string), and
 *   `ticks`, changed 130 times, more entries than one response holds.
 * - `reloads`: a `settings` store followed across a reload, whose second
 *   instance starts with the theme the first one saved, and two `note`
 *   instances alive at once, both destroyed.
 */
export type Fixture = 'shop' | 'capped' | 'reloads' | 'large';

/** Where the fixture `name` is checked in. */
export function fixturePath(name: Fixture): string {
  return join(import.meta.dirname, 'fixtures', `${name}.whystate.json`);
}

/** The fixture `name`, parsed, for a test that writes a variant of it. */
export function readFixture(name: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(fixturePath(name), 'utf8')) as Record<string, unknown>;
}

export interface Agent {
  /** Calls an MCP tool and returns its JSON result, its first text block. Throws if the tool reports an error. */
  call(tool: string, args?: Record<string, unknown>): Promise<unknown>;
  /**
   * Like {@link call}, but also returns the notes: the text blocks after the
   * JSON result, such as which session answered when the tool defaulted to one.
   */
  callWithNotes(tool: string, args?: Record<string, unknown>): Promise<{ result: unknown; notes: string[] }>;
  /** Calls an MCP tool that is expected to fail and returns its error text. */
  callError(tool: string, args?: Record<string, unknown>): Promise<string>;
  /** Calls an MCP tool and returns its first text block as sent, unparsed. */
  text(tool: string, args?: Record<string, unknown>): Promise<string>;
  /** The tools as `tools/list` gives them to an agent. */
  tools(): Promise<{ name: string; description?: string; inputSchema: Record<string, unknown> }[]>;
}

/** A `list_entries` entry, as far as tests read it. */
export interface Entry {
  id: number;
  kind: string;
  store?: string;
  time: string;
  paths?: string[];
  [field: string]: unknown;
}

/**
 * The ids of a list of entries or items, or of a `list_entries` or
 * `path_history` result, to compare with the ids of entries a test took.
 */
export function ids(list: unknown): number[] {
  return itemsOf(list).map((item) => item.id);
}

/** The entries of a `list_entries` result, or the items of a `path_history` one; a list as it is. */
export function itemsOf(list: unknown): { id: number }[] {
  if (Array.isArray(list)) return list as { id: number }[];
  const { entries, items } = list as { entries?: { id: number }[]; items?: { id: number }[] };
  return entries ?? items ?? [];
}

/** What a one-shot CLI command printed, and its exit code. */
export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a one-shot `whystate` command, such as `query list_stores`, and waits for it to exit. */
export function runCli(args: string[]): Promise<CliRun> {
  const child = spawn(cli[0], [...cli.slice(1), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export interface SeamThree {
  /** This test's agent, a real MCP client of a real `whystate mcp`. Read it inside a test or hook. */
  readonly agent: Agent;
  /**
   * Runs `whystate query <args>` against this test's daemon, as an agent
   * without MCP would: `query(['list_stores'])`.
   */
  query(args: string[]): Promise<CliRun>;
  /**
   * The id of the session the fixture was imported as. With no live session,
   * it is also the session tools default to.
   */
  readonly session: string;
  /** Writes `contents` to a file in a folder of this test's own, and returns its path. */
  file(name: string, contents: string): string;
  /**
   * Every entry `list_entries` gives for `filter` (its inputs: `store`, `path`,
   * `cause`, `since`), oldest first, paging forward from `since` (the start
   * of the log without it) until it has the `total`. Take the ids for `at`,
   * `since` and `get_entry` from what this returns, never a hard-coded number.
   */
  entries(filter?: Record<string, unknown>): Promise<Entry[]>;
  /**
   * The `change` entries of `store` (an instance id such as `cart#1`, or a
   * name), oldest first: those that touched `path`, or all of them without one.
   */
  changes(store: string, path?: string): Promise<Entry[]>;
}

/**
 * The seam 3 setup for a spec file: call it at the top of a `describe`. Before
 * each test it starts a real daemon (`whystate --port 0`) and a real
 * `whystate mcp` connected to it, and, given a `fixture`, imports it with
 * `import_session`. After each test it stops both. No app ever connects, so
 * the imported fixture is the only session, and the default one. `query`
 * runs `whystate query` against the same daemon.
 */
export function useSeamThree(fixture?: Fixture): SeamThree {
  let current: { daemon: ChildProcess; port: number; client: Client; agent: Agent; session?: string; dir?: string } | undefined;
  const started = () => {
    if (!current) throw new Error('useSeamThree: the daemon and agent exist only inside a test');
    return current;
  };

  beforeEach(async () => {
    const daemon = spawn(cli[0], [...cli.slice(1), '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await readPort(daemon);
    const client = new Client({ name: 'whystate-test-agent', version: '0.0.0' });
    current = { daemon, port, client, agent: agentFor(client) };
    await client.connect(
      new StdioClientTransport({ command: cli[0], args: [...cli.slice(1), 'mcp', '--port', String(port)], stderr: 'inherit' }),
    );
    if (fixture !== undefined) {
      const imported = (await current.agent.call('import_session', { path: fixturePath(fixture) })) as { session: string };
      current.session = imported.session;
    }
  });

  afterEach(async () => {
    if (!current) return;
    const { daemon, client, dir } = current;
    current = undefined;
    await client.close();
    await stopProcess(daemon);
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  const entries = async (filter: Record<string, unknown> = {}) => {
    const all: Entry[] = [];
    let since: unknown = filter['since'] ?? 0;
    for (;;) {
      const page = (await started().agent.call('list_entries', { ...filter, since, limit: 5000 })) as { total: number; entries: Entry[] };
      all.push(...page.entries);
      // `total` counts the matches after `since`: this page holds the rest when it holds that many.
      if (page.entries.length >= page.total || page.entries.length === 0) return all;
      since = page.entries.at(-1)!.id;
    }
  };

  return {
    get agent() {
      return started().agent;
    },
    entries,
    query(args) {
      return runCli(['query', ...args, '--port', String(started().port)]);
    },
    async changes(store, path) {
      const changes = await entries(path === undefined ? { store } : { store, path });
      return changes.filter((entry) => entry.kind === 'change');
    },
    get session() {
      const { session } = started();
      if (session === undefined) throw new Error('useSeamThree: no fixture was imported');
      return session;
    },
    file(name, contents) {
      const state = started();
      state.dir ??= mkdtempSync(join(tmpdir(), 'whystate-seam3-'));
      const path = join(state.dir, name);
      writeFileSync(path, contents);
      return path;
    },
  };
}

function agentFor(client: Client): Agent {
  const callTool = async (tool: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const content = result.content as { type: string; text: string }[];
    return { isError: result.isError === true, texts: content.map((part) => part.text) };
  };
  /** The JSON result is the first text block; the blocks after it are notes. */
  const callWithNotes = async (tool: string, args: Record<string, unknown> = {}) => {
    const { isError, texts } = await callTool(tool, args);
    if (isError) throw new Error(`${tool} failed: ${texts.join('\n')}`);
    const [json, ...notes] = texts;
    return { result: JSON.parse(json ?? '') as unknown, notes };
  };
  return {
    callWithNotes,
    async call(tool, args = {}) {
      return (await callWithNotes(tool, args)).result;
    },
    async callError(tool, args = {}) {
      const { isError, texts } = await callTool(tool, args);
      const text = texts.join('\n');
      if (!isError) throw new Error(`${tool} succeeded unexpectedly: ${text}`);
      return text;
    },
    async text(tool, args = {}) {
      const { isError, texts } = await callTool(tool, args);
      if (isError) throw new Error(`${tool} failed: ${texts.join('\n')}`);
      return texts[0] ?? '';
    },
    async tools() {
      return (await client.listTools()).tools;
    },
  };
}

function readPort(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', (line) => {
      const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
      if (match) resolve(Number(match[1]));
    });
    child.once('exit', (code) => reject(new Error(`whystate exited with code ${code} before listening`)));
  });
}

function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill();
  });
}
