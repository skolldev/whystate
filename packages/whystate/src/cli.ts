#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { DAEMON_HOST, DEFAULT_PORT } from '@whystate/protocol';
import { startDaemon } from './daemon.ts';
import { serveMcp } from './mcp.ts';

const usage = `Usage:
  whystate [--port <port>]       Start the daemon (default port ${DEFAULT_PORT})
  whystate mcp [--port <port>]   Serve MCP over stdio, starting the daemon if it isn't running`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', short: 'p' },
    help: { type: 'boolean', short: 'h' },
  },
});

const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
const command = positionals[0];

if (values.help) {
  console.log(usage);
} else if (!Number.isInteger(port) || port < 0 || port > 65535) {
  fail(`Invalid port: ${values.port}`);
} else if (command === undefined) {
  await runDaemon(port);
} else if (command === 'mcp') {
  await serveMcp(port);
} else {
  fail(`Unknown command: ${command}`);
}

async function runDaemon(port: number): Promise<void> {
  try {
    const daemon = await startDaemon(port);
    console.log(`whystate daemon listening on http://${DAEMON_HOST}:${daemon.port}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      fail(`Port ${port} is already in use. A whystate daemon may already be running; pass --port to use another port.`);
    }
    throw error;
  }
}

function fail(message: string): never {
  console.error(`${message}\n\n${usage}`);
  process.exit(1);
}
