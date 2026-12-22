#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { DAEMON_HOST, DEFAULT_PORT } from '@whystate/protocol';
import { DaemonClient, errorMessage } from './daemon-api.ts';
import { startDaemon } from './daemon.ts';
import { importFile } from './import-file.ts';
import { DEFAULT_MAX_ENTRIES } from './sessions.ts';
import { serveMcp } from './mcp.ts';
import { runQuery } from './query.ts';

const usage = `Usage:
  whystate [--port <port>] [--max-entries <n>]
                                 Start the daemon (default port ${DEFAULT_PORT}), keeping n log
                                 entries per session (default ${DEFAULT_MAX_ENTRIES})
  whystate mcp [--port <port>] [--max-entries <n>]
                                 Serve MCP over stdio, starting the daemon if it isn't running;
                                 a daemon it starts keeps n entries per session. A daemon that
                                 is already running keeps its own cap
  whystate import <file> [--port <port>]
                                 Load an export into the running daemon as a new imported
                                 session, and print its id
  whystate query <tool> [--<input> <value>]... [--port <port>]
                                 Run one tool against the running daemon, for agents that
                                 can't use MCP; \`whystate query --help\` lists the tools
  whystate stop [--port <port>]  Stop the daemon on the port; its log is lost. Apps
                                 reconnect once a daemon runs there again`;

if (process.argv[2] === 'query') {
  await runQuery(process.argv.slice(3));
} else {
  await main();
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string', short: 'p' },
      'max-entries': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  const command = positionals[0];
  const givenMaxEntries = values['max-entries'] === undefined ? undefined : Number(values['max-entries']);
  const maxEntries = givenMaxEntries ?? DEFAULT_MAX_ENTRIES;

  if (values.help) {
    console.log(usage);
  } else if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail(`Invalid port: ${values.port}`);
  } else if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    fail(`Invalid --max-entries: ${values['max-entries']}`);
  } else if (command === undefined) {
    await runDaemon(port, maxEntries);
  } else if (command === 'mcp') {
    await serveMcp(port, { maxEntries: givenMaxEntries });
  } else if (command === 'import') {
    const [, file, ...extra] = positionals;
    if (file === undefined) fail('whystate import needs the export file to load.');
    if (extra.length > 0) fail(`whystate import loads one file at a time; unexpected: ${extra.join(' ')}`);
    await runImport(file, port);
  } else if (command === 'stop') {
    if (positionals.length > 1) fail(`whystate stop takes no arguments but --port; unexpected: ${positionals.slice(1).join(' ')}`);
    await runStop(port);
  } else {
    fail(`Unknown command: ${command}`);
  }
}

async function runDaemon(port: number, maxEntries: number): Promise<void> {
  try {
    const daemon = await startDaemon(port, maxEntries);
    console.log(`whystate daemon listening on http://${DAEMON_HOST}:${daemon.port}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      fail(`Port ${port} is already in use. A whystate daemon may already be running; pass --port to use another port.`);
    }
    throw error;
  }
}

async function runImport(file: string, port: number): Promise<void> {
  const daemon = new DaemonClient(port, '`whystate import`');
  try {
    const { session } = await importFile(file, (tool, args) => daemon.ask(tool, args, { start: false }));
    console.log(session);
  } catch (error) {
    console.error(`whystate import: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

async function runStop(port: number): Promise<void> {
  try {
    const stopped = await new DaemonClient(port, '`whystate stop`').stop();
    console.log(stopped ? `whystate daemon on port ${port} stopped.` : `No whystate daemon on port ${port}.`);
  } catch (error) {
    console.error(`whystate stop: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

function fail(message: string): never {
  console.error(`${message}\n\n${usage}`);
  process.exit(1);
}
