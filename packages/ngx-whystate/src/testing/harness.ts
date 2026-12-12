import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TestBed } from '@angular/core/testing';
import { provideWhyState } from '../public-api';

/**
 * The `whystate` CLI, run from its TypeScript source. `--conditions=source`
 * makes workspace packages resolve to their sources too, so no build is needed.
 */
const cli = join(dirname(createRequire(import.meta.url).resolve('whystate/package.json')), 'src', 'cli.ts');
export const cliCommand = { command: process.execPath, args: ['--conditions=source', cli] };

export interface Daemon {
  port: number;
  /** What an app passes to `provideWhyState({ url })`. */
  url: string;
  stop(): Promise<void>;
}

export interface DaemonOptions {
  maxChanges?: number;
}

/** Starts a real daemon process (`whystate --port 0`) on a random free port. */
export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const maxChanges = options.maxChanges === undefined ? [] : ['--max-changes', String(options.maxChanges)];
  const child = spawn(cliCommand.command, [...cliCommand.args, '--port', '0', ...maxChanges], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await readPort(child);
  return {
    port,
    url: `ws://127.0.0.1:${port}/app`,
    stop: () => stopProcess(child),
  };
}

export interface Agent {
  /** Calls an MCP tool and returns its JSON result. Throws if the tool reports an error. */
  call(tool: string, args?: Record<string, unknown>): Promise<unknown>;
  /** Calls an MCP tool that is expected to fail and returns its error text. */
  callError(tool: string, args?: Record<string, unknown>): Promise<string>;
  /** The description of an MCP tool, as an agent sees it when it lists the tools. */
  describe(tool: string): Promise<string>;
  close(): Promise<void>;
}

/** Connects a real MCP client to a real `whystate mcp` process. */
export async function connectAgent(port: number): Promise<Agent> {
  const client = new Client({ name: 'whystate-test-agent', version: '0.0.0' });
  const transport = new StdioClientTransport({
    command: cliCommand.command,
    args: [...cliCommand.args, 'mcp', '--port', String(port)],
    stderr: 'inherit',
  });
  await client.connect(transport);

  const callTool = async (tool: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const content = result.content as { type: string; text: string }[];
    return { isError: result.isError === true, text: content.map((part) => part.text).join('\n') };
  };

  return {
    async call(tool, args = {}) {
      const { isError, text } = await callTool(tool, args);
      if (isError) throw new Error(`${tool} failed: ${text}`);
      return JSON.parse(text) as unknown;
    },
    async callError(tool, args = {}) {
      const { isError, text } = await callTool(tool, args);
      if (!isError) throw new Error(`${tool} succeeded unexpectedly: ${text}`);
      return text;
    },
    async describe(tool) {
      const { tools } = await client.listTools();
      const found = tools.find((candidate) => candidate.name === tool);
      if (!found) throw new Error(`no tool named ${tool}`);
      return found.description ?? '';
    },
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
