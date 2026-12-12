import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { APP_SOCKET_PATH, DAEMON_HOST } from '@whystate/protocol';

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

/**
 * Starts a real daemon process (`whystate --port 0`) on a random free port, or
 * on `port`, e.g. one an app is already trying to reach.
 */
export async function startDaemon(options: { maxChanges?: number; port?: number } = {}): Promise<Daemon> {
  const maxChanges = options.maxChanges === undefined ? [] : ['--max-changes', String(options.maxChanges)];
  const port = String(options.port ?? 0);
  const child = spawn(cliCommand.command, [...cliCommand.args, '--port', port, ...maxChanges], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const boundPort = await readPort(child);
  return {
    port: boundPort,
    url: appUrl(boundPort),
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
