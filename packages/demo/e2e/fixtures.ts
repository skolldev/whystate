import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { test as base, expect } from '@playwright/test';
import { APP_SOCKET_PATH, DAEMON_HOST } from '@whystate/protocol';

const require = createRequire(import.meta.url);
const demoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The `whystate` CLI, run from its TypeScript source as seam 1 runs it.
 * `--conditions=source` makes workspace packages resolve to their sources, so
 * no build is needed.
 */
const cli = [process.execPath, '--conditions=source', join(dirname(require.resolve('whystate/package.json')), 'src', 'cli.ts')] as const;

/** A `list_entries` entry, as far as the test reads it. */
export interface Entry {
  id: number;
  kind: string;
  [field: string]: unknown;
}

export interface Agent {
  /** Calls an MCP tool and returns its JSON result. Throws if the tool reports an error. */
  call(tool: string, args?: Record<string, unknown>): Promise<unknown>;
  /** Polls `list_entries` (with `args`) until its entries match `expected`, then returns them. */
  entries(expected: Record<string, unknown>[], args?: Record<string, unknown>): Promise<Entry[]>;
}

interface Fixtures {
  /** The demo app on `ng serve`, in dev mode. */
  demo: { url: string };
  /** A real daemon (`whystate --port 0`) on a random free port. */
  daemon: { port: number; url: string };
  /** A real MCP client connected to a real `whystate mcp` process for {@link daemon}. */
  agent: Agent;
}

export const test = base.extend<Fixtures>({
  // eslint-disable-next-line no-empty-pattern
  demo: async ({}, use) => {
    const server = spawn(process.execPath, [require.resolve('@angular/cli/bin/ng.js'), 'serve', '--port', '0'], {
      cwd: demoRoot,
      env: { ...process.env, NG_CLI_ANALYTICS: 'false' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      const port = await readPort(server, /Local:\s+http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)/);
      await use({ url: `http://localhost:${port}/` });
    } finally {
      await stop(server);
    }
  },

  // eslint-disable-next-line no-empty-pattern
  daemon: async ({}, use) => {
    const daemon = spawn(cli[0], [...cli.slice(1), '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const port = await readPort(daemon, /listening on http:\/\/127\.0\.0\.1:(\d+)/);
      // What `provideWhyState({ url })` takes; the demo reads it from `?daemon=`.
      await use({ port, url: `ws://${DAEMON_HOST}:${port}${APP_SOCKET_PATH}` });
    } finally {
      await stop(daemon);
    }
  },

  agent: async ({ daemon }, use) => {
    const client = new Client({ name: 'whystate-smoke-test', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({ command: cli[0], args: [...cli.slice(1), 'mcp', '--port', String(daemon.port)], stderr: 'inherit' }),
    );
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name: tool, arguments: args });
      const texts = (result.content as { text: string }[]).map((part) => part.text);
      if (result.isError === true) throw new Error(`${tool} failed: ${texts.join('\n')}`);
      // The JSON result is the first block; notes, such as which session answered, may follow.
      return JSON.parse(texts[0] ?? '') as unknown;
    };
    try {
      await use({
        call,
        async entries(expected, args = {}) {
          let entries: unknown;
          // Until the app connects, list_entries fails: the poll shows why.
          await expect
            .poll(
              async () =>
                (entries = await call('list_entries', args).then(
                  (result) => (result as { entries: Entry[] }).entries,
                  (error: Error) => error.message,
                )),
            )
            .toMatchObject(expected);
          return entries as Entry[];
        },
      });
    } finally {
      await client.close();
    }
  },
});

export { expect };

/** Resolves with the port in the first line of `child`'s output that matches `pattern`. */
function readPort(child: ChildProcess, pattern: RegExp): Promise<number> {
  return new Promise((resolve, reject) => {
    createInterface({ input: child.stdout! }).on('line', (line) => {
      // Without colour codes, which the dev server may print.
      // eslint-disable-next-line no-control-regex
      const match = pattern.exec(line.replace(/\x1b\[[0-9;]*m/g, ''));
      if (match) resolve(Number(match[1]));
    });
    child.once('exit', (code) => reject(new Error(`${child.spawnargs.join(' ')} exited with code ${code} before listening`)));
  });
}

function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill();
  });
}
