// Prints the size of the MCP server's `tools/list` answer: the tool names,
// descriptions and input schemas an agent loads in every session. Each tool's
// share is printed too, largest first, to show where the bytes go.
// Runs the CLI from source against a daemon it starts on a free port and stops
// after, so it needs no build: `pnpm --filter whystate tools-list-size`.
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn, stop } from '../../../tools/lint/commands.ts';

const cli = [process.execPath, '--conditions=source', join(import.meta.dirname, '..', 'src', 'cli.ts')] as const;

const daemon = spawn(cli[0], [...cli.slice(1), '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const port = await new Promise<number>((resolve, reject) => {
    createInterface({ input: daemon.stdout! }).on('line', (line) => {
      const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
      if (match) resolve(Number(match[1]));
    });
    daemon.once('exit', (code) => reject(new Error(`the daemon exited with code ${code} before listening`)));
    setTimeout(() => reject(new Error('the daemon did not say it was listening within 30 s')), 30_000).unref();
  });
  const client = new Client({ name: 'whystate-tools-list-size', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({ command: cli[0], args: [...cli.slice(1), 'mcp', '--port', String(port)], stderr: 'inherit' }),
  );
  try {
    const result = await client.listTools();
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
    console.log(`tools/list: ${bytes(result)} bytes (the result as compact JSON)`);
    for (const tool of [...result.tools].sort((a, b) => bytes(b) - bytes(a))) {
      console.log(`  ${tool.name}: ${bytes(tool)}`);
    }
  } finally {
    await client.close();
  }
} finally {
  stop(daemon);
}
