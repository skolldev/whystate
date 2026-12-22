import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { test as base, expect } from '@playwright/test';
import { cli, daemonPattern, daemonUrl, readPort, servePattern, stop } from './processes.ts';

const require = createRequire(import.meta.url);
const demoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export interface Entry {
  id: number;
  kind: string;
  [field: string]: unknown;
}

export interface Agent {
  call(tool: string, args?: Record<string, unknown>): Promise<unknown>;
  entries(expected: Record<string, unknown>[], args?: Record<string, unknown>): Promise<Entry[]>;
}

interface Fixtures {
  demo: { url: string };
  daemon: { port: number; url: string };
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
      const port = await readPort(server, servePattern);
      await use({ url: `http://localhost:${port}/` });
    } finally {
      await stop(server);
    }
  },

  // eslint-disable-next-line no-empty-pattern
  daemon: async ({}, use) => {
    const daemon = spawn(cli[0], [...cli.slice(1), '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const port = await readPort(daemon, daemonPattern);
      await use({ port, url: daemonUrl(port) });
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
      return JSON.parse(texts[0] ?? '') as unknown;
    };
    try {
      await use({
        call,
        async entries(expected, args = {}) {
          let entries: unknown;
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
