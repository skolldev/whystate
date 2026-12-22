import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TestBed } from '@angular/core/testing';
import { APP_SOCKET_PATH, DAEMON_HOST } from '@whystate/protocol';
import { MAX_RETRY_DELAY } from '../lib/connection';
import { provideWhyState } from '../public-api';

const cli = join(dirname(createRequire(import.meta.url).resolve('whystate/package.json')), 'src', 'cli.ts');
export const cliCommand = { command: process.execPath, args: ['--conditions=source', cli] };

export const reconnect = { timeout: 2 * MAX_RETRY_DELAY };

export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runCli(args: string[], options: { cwd?: string } = {}): Promise<CliRun> {
  const child = spawn(cliCommand.command, [...cliCommand.args, ...args], {
    cwd: options.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export interface Daemon {
  port: number;
  url: string;
  exited: Promise<number | null>;
  stop(): Promise<void>;
}

export interface DaemonOptions {
  maxEntries?: number;
  port?: number;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const maxEntriesArgs = options.maxEntries === undefined ? [] : ['--max-entries', String(options.maxEntries)];
  const port = String(options.port ?? 0);
  const child = spawn(cliCommand.command, [...cliCommand.args, '--port', port, ...maxEntriesArgs], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const boundPort = await readPort(child);
  return {
    port: boundPort,
    url: appUrl(boundPort),
    exited,
    stop: () => stopProcess(child),
  };
}

export function appUrl(port: number): string {
  return `ws://${DAEMON_HOST}:${port}${APP_SOCKET_PATH}`;
}

export interface Link {
  url: string;
  cut(): void;
  restore(): void;
  failedConnects(): number;
  close(): Promise<void>;
}

export async function linkTo(port: number): Promise<Link> {
  const sockets = new Set<Socket>();
  let cut = false;
  let failed = 0;
  const server = createServer((app) => {
    if (cut) {
      failed += 1;
      app.destroy();
      return;
    }
    const daemon = connect(port, DAEMON_HOST);
    for (const socket of [app, daemon]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
    }
    app.pipe(daemon).pipe(app);
    app.on('close', () => {
      const daemonAnswered = daemon.bytesRead > 0;
      if (!daemonAnswered) failed += 1;
      daemon.destroy();
    });
    daemon.on('close', () => app.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, DAEMON_HOST, resolve));
  return {
    url: appUrl((server.address() as AddressInfo).port),
    cut() {
      cut = true;
      for (const socket of sockets) socket.destroy();
    },
    restore() {
      cut = false;
    },
    failedConnects: () => failed,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export interface Agent {
  call(tool: string, args?: Record<string, unknown>): Promise<unknown>;
  callWithNotes(tool: string, args?: Record<string, unknown>): Promise<{ result: unknown; notes: string[] }>;
  callError(tool: string, args?: Record<string, unknown>): Promise<string>;
  describe(tool: string, input?: string): Promise<string>;
  stderr(): string;
  entries(
    expected: Record<string, unknown>[],
    args?: Record<string, unknown>,
    poll?: { timeout?: number },
  ): Promise<Entry[]>;
  close(): Promise<void>;
}

export interface Entry {
  id: number;
  kind: string;
  [field: string]: unknown;
}

export function ids(list: unknown): number[] {
  return itemsOf(list).map((item) => item.id);
}

export function itemsOf(list: unknown): Entry[] {
  if (Array.isArray(list)) return list as Entry[];
  const { entries, items } = list as { entries?: Entry[]; items?: Entry[] };
  return entries ?? items ?? [];
}

export async function connectAgent(port: number, options: { cwd?: string; args?: string[] } = {}): Promise<Agent> {
  const client = new Client({ name: 'whystate-test-agent', version: '0.0.0' });
  const transport = new StdioClientTransport({
    command: cliCommand.command,
    args: [...cliCommand.args, 'mcp', '--port', String(port), ...(options.args ?? [])],
    stderr: 'pipe',
    cwd: options.cwd,
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    process.stderr.write(chunk);
  });
  await client.connect(transport);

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

  const call = async (tool: string, args: Record<string, unknown> = {}) => (await callWithNotes(tool, args)).result;

  return {
    call,
    callWithNotes,
    async callError(tool, args = {}) {
      const { isError, texts } = await callTool(tool, args);
      const text = texts.join('\n');
      if (!isError) throw new Error(`${tool} succeeded unexpectedly: ${text}`);
      return text;
    },
    async describe(tool, input) {
      const { tools } = await client.listTools();
      const found = tools.find((candidate) => candidate.name === tool);
      if (!found) throw new Error(`no tool named ${tool}`);
      if (input === undefined) return found.description ?? '';
      const properties = found.inputSchema.properties ?? {};
      if (!Object.hasOwn(properties, input)) throw new Error(`${tool} has no input named ${input}`);
      return (properties[input] as { description?: string }).description ?? '';
    },
    async entries(expected, args = {}, poll = {}) {
      let entries: Entry[] = [];
      await expect
        .poll(async () => (entries = ((await call('list_entries', args)) as { entries: Entry[] }).entries), poll)
        .toMatchObject(expected);
      return entries;
    },
    stderr: () => stderr,
    close: () => client.close(),
  };
}

export interface SeamOne {
  readonly daemon: Daemon;
  readonly agent: Agent;
  restart(options: DaemonOptions): Promise<void>;
  reconnectAgent(): Promise<void>;
}

export function useSeamOne(options: { provide?: boolean } = {}): SeamOne {
  let current: { daemon: Daemon; agent: Agent } | undefined;
  const start = async (daemonOptions?: DaemonOptions) => {
    const daemon = await startDaemon(daemonOptions);
    current = { daemon, agent: await connectAgent(daemon.port) };
  };
  const stop = async () => {
    await current?.agent.close();
    await current?.daemon.stop();
    current = undefined;
  };
  const started = () => {
    if (!current) throw new Error('useSeamOne: the daemon and agent exist only inside a test');
    return current;
  };

  beforeEach(async () => {
    await start();
    if (options.provide !== false) {
      TestBed.configureTestingModule({ providers: [provideWhyState({ url: started().daemon.url })] });
    }
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await stop();
  });

  return {
    get daemon() {
      return started().daemon;
    },
    get agent() {
      return started().agent;
    },
    async restart(daemonOptions) {
      await stop();
      await start(daemonOptions);
    },
    async reconnectAgent() {
      const { daemon, agent } = started();
      await agent.close();
      current = { daemon, agent: await connectAgent(daemon.port) };
    },
  };
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function stopDaemonOnPort(port: number): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined);
  if (!response) return;
  const { pid } = (await response.json()) as { pid: number };
  process.kill(pid);
  while (await fetch(`http://127.0.0.1:${port}/health`).then(() => true, () => false)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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

export function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill();
  });
}
