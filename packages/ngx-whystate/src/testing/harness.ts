import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TestBed } from '@angular/core/testing';
import { APP_SOCKET_PATH, DAEMON_HOST } from '@whystate/protocol';
import { provideWhyState } from '../public-api';

/**
 * The `whystate` CLI, run from its TypeScript source. `--conditions=source`
 * makes workspace packages resolve to their sources too, so no build is needed.
 */
const cli = join(dirname(createRequire(import.meta.url).resolve('whystate/package.json')), 'src', 'cli.ts');
export const cliCommand = { command: process.execPath, args: ['--conditions=source', cli] };

export interface CliRun {
  /** The exit code. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs a one-shot `whystate` command, such as `import <file>`, in `cwd`
 * (default: the test's), and waits for it to exit.
 */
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
  /** What an app passes to `provideWhyState({ url })`. */
  url: string;
  /** Resolves with the process's exit code once it exits, however it was stopped. */
  exited: Promise<number | null>;
  stop(): Promise<void>;
}

export interface DaemonOptions {
  /** The daemon's log cap: how many entries it keeps per session (`--max-entries`). Default: the daemon's. */
  maxEntries?: number;
  /** The port to listen on, e.g. one an app is already trying to reach. Default: a random free port. */
  port?: number;
}

/**
 * Starts a real daemon process (`whystate --port 0`) on a random free port, or
 * on `port`, e.g. one an app is already trying to reach.
 */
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

/** What an app passes to `provideWhyState({ url })` to reach a daemon on `port`. */
export function appUrl(port: number): string {
  return `ws://${DAEMON_HOST}:${port}${APP_SOCKET_PATH}`;
}

export interface Link {
  /** What an app passes to `provideWhyState({ url })` to reach the daemon through the link. */
  url: string;
  /** Drops every connection through the link and refuses new ones, while the daemon keeps running. */
  cut(): void;
  /** Lets connections through again. */
  restore(): void;
  close(): Promise<void>;
}

/** A TCP link between the app and a daemon on `port`, which a test can cut like a flaky network. */
export async function linkTo(port: number): Promise<Link> {
  const sockets = new Set<Socket>();
  let cut = false;
  const server = createServer((app) => {
    if (cut) {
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
    app.on('close', () => daemon.destroy());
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
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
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
  /**
   * The description of an MCP tool, or with `input` of one of its inputs, as
   * an agent sees it when it lists the tools.
   */
  describe(tool: string, input?: string): Promise<string>;
  /** What the `whystate mcp` process has written to stderr so far. It is also echoed to the test's stderr. */
  stderr(): string;
  /**
   * Polls `list_entries` (with `args`) until its entries match `expected`, then
   * returns them. Match each entry on `kind` and what it changed, not on its id,
   * and take the ids for `at`, `since` and `get_entry` from what this returns.
   * `poll` overrides `expect.poll`'s options, such as a longer `timeout` for a
   * wait on the app's reconnect.
   */
  entries(
    expected: Record<string, unknown>[],
    args?: Record<string, unknown>,
    poll?: { timeout?: number },
  ): Promise<Entry[]>;
  close(): Promise<void>;
}

/** A `list_entries` entry, as far as tests read it. */
export interface Entry {
  id: number;
  kind: string;
  [field: string]: unknown;
}

/**
 * The ids of a list of entries, or of a `list_entries` or `path_history`
 * result, to compare with the ids of entries a test matched.
 */
export function ids(list: unknown): number[] {
  return itemsOf(list).map((item) => item.id);
}

/** The entries of a `list_entries` result, or the items of a `path_history` one; a list as it is. */
export function itemsOf(list: unknown): Entry[] {
  if (Array.isArray(list)) return list as Entry[];
  const { entries, items } = list as { entries?: Entry[]; items?: Entry[] };
  return entries ?? items ?? [];
}

/**
 * Connects a real MCP client to a real `whystate mcp` process, running in
 * `cwd` (default: the test's), against which relative export paths resolve.
 * `args` are passed to `whystate mcp` after `--port`, such as `--max-entries 5`.
 */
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

  /** The JSON result is the first text block; the blocks after it are notes. */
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
  /** This test's daemon. Read it inside a test or hook, never at `describe` time. */
  readonly daemon: Daemon;
  /** This test's agent, connected to {@link daemon}. */
  readonly agent: Agent;
  /** Replaces this test's daemon and agent with ones started with `options`. Call it before configuring TestBed. */
  restart(options: DaemonOptions): Promise<void>;
  /** Replaces this test's agent with a new one on the same daemon, as when the MCP server restarts. */
  reconnectAgent(): Promise<void>;
}

/**
 * The seam 1 setup for a spec file: call it at the top of a `describe`. Before
 * each test it starts a fresh daemon and connects an agent to it, so each test
 * starts with an empty log, and unless `provide` is false it configures TestBed
 * with `provideWhyState({ url: daemon.url })`. After each test it resets TestBed
 * and stops both.
 */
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

/** A port nothing listens on right now. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Stops a daemon we didn't start ourselves, such as one `whystate mcp` started
 * in the background, using the pid it reports on `/health`.
 */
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
