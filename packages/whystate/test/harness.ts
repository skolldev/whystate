import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach } from 'vitest';

const packageDir = join(import.meta.dirname, '..');
const cli = [process.execPath, '--conditions=source', join(packageDir, 'src', 'cli.ts')] as const;

export interface OtherVersion {
  run(args: string[]): Promise<CliRun>;
  startDaemon(): Promise<{ port: string; stop(): Promise<void> }>;
  remove(): void;
}

export function whystateAtVersion(version: string): OtherVersion {
  const dir = mkdtempSync(join(tmpdir(), 'whystate-other-version-'));
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as Record<string, unknown>;
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, version }));
  cpSync(join(packageDir, 'src'), join(dir, 'src'), { recursive: true });
  symlinkSync(join(packageDir, 'node_modules'), join(dir, 'node_modules'), 'junction');
  const command = [cli[0], cli[1], join(dir, 'src', 'cli.ts')] as const;
  return {
    run: (args) => runCommand(command, args),
    async startDaemon() {
      const daemon = spawn(command[0], [...command.slice(1), '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
      return { port: String(await readPort(daemon)), stop: () => stopProcess(daemon) };
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export type Fixture = 'shop' | 'capped' | 'gaps' | 'reloads' | 'large';

export function fixturePath(name: Fixture): string {
  return join(import.meta.dirname, 'fixtures', `${name}.whystate.json`);
}

export function readFixture(name: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(fixturePath(name), 'utf8')) as Record<string, unknown>;
}

export interface Agent {
  call(tool: string, args?: Record<string, unknown>): Promise<unknown>;
  callWithNotes(tool: string, args?: Record<string, unknown>): Promise<{ result: unknown; notes: string[] }>;
  callError(tool: string, args?: Record<string, unknown>): Promise<string>;
  text(tool: string, args?: Record<string, unknown>): Promise<string>;
  tools(): Promise<{ name: string; description?: string; inputSchema: Record<string, unknown> }[]>;
  instructions(): string;
}

export interface Entry {
  id: number;
  kind: string;
  store?: string;
  time: string;
  paths?: string[];
  [field: string]: unknown;
}

export function ids(list: unknown): number[] {
  return itemsOf(list).map((item) => item.id);
}

export function itemsOf(list: unknown): { id: number }[] {
  if (Array.isArray(list)) return list as { id: number }[];
  const { entries, items } = list as { entries?: { id: number }[]; items?: { id: number }[] };
  return entries ?? items ?? [];
}

export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runCli(args: string[]): Promise<CliRun> {
  return runCommand(cli, args);
}

function runCommand(command: readonly [string, ...string[]], args: string[]): Promise<CliRun> {
  const child = spawn(command[0], [...command.slice(1), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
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
  readonly agent: Agent;
  query(args: string[]): Promise<CliRun>;
  readonly session: string;
  readonly port: string;
  file(name: string, contents: string): string;
  entries(filter?: Record<string, unknown>): Promise<Entry[]>;
  changes(store: string, path?: string): Promise<Entry[]>;
}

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
    get port() {
      return String(started().port);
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
    instructions: () => client.getInstructions() ?? '',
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
