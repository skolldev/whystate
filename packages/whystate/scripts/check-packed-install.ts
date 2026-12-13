// Fails if the packed whystate package doesn't work where a user installs it.
// Packs it, installs the tarball with npm into a temporary project outside the
// workspace, starts the daemon from there, connects `whystate mcp` to it and
// checks the tools it lists. The expected tool list comes from the CLI's
// sources, so a new tool needs no change here.
// Run by CI after `pnpm check`, which builds dist/ (docs/agents/testing.md).
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const name = 'check-packed-install';
const packageDir = resolve(import.meta.dirname, '..');
const scratch = mkdtempSync(join(tmpdir(), 'whystate-packed-'));
const children: ChildProcessWithoutNullStreams[] = [];

class CheckFailed extends Error {}

function fail(step: string, detail = ''): never {
  throw new CheckFailed(`${name}: ${step}${detail ? `\n${detail.trim()}` : ''}`);
}

/** Runs a command to completion, failing the check with its output if it fails. */
function run(step: string, command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    fail(`${step} failed (${command} ${args.join(' ')}, exit ${result.status ?? result.signal})`, `${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

function start(command: string, args: string[], cwd: string): { child: ChildProcessWithoutNullStreams; stderr: () => string } {
  const child = spawn(command, args, { cwd });
  children.push(child);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  return { child, stderr: () => stderr };
}

/** Starts the daemon on a free port and returns the port it prints. */
async function startDaemon(bin: string, cwd: string): Promise<number> {
  const { child, stderr } = start(bin, ['--port', '0'], cwd);
  let stdout = '';
  child.stdout.setEncoding('utf8');
  return new Promise((resolvePort, reject) => {
    const timer = setTimeout(() => reject(new CheckFailed(`${name}: the daemon did not start within 10 s\n${stdout}${stderr()}`)), 10_000);
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      const match = /listening on http:\/\/[^:]+:(\d+)/.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolvePort(Number(match[1]));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new CheckFailed(`${name}: the daemon exited with code ${code} before it started\n${stdout}${stderr()}`));
    });
  });
}

interface McpAnswer {
  tools: string[];
  /** The text of a `list_sessions` call: answered by the daemon, so it proves the connection. */
  sessions: string;
}

/**
 * Speaks MCP over stdio to a `whystate mcp` process, by hand, so the check
 * needs nothing installed beyond the package under test.
 */
async function askMcp(label: string, command: string, args: string[], cwd: string): Promise<McpAnswer> {
  const { child, stderr } = start(command, args, cwd);
  const pending = new Map<number, (result: unknown) => void>();
  let buffer = '';
  let exited: number | null | undefined;
  child.on('exit', (code) => (exited = code));
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string } };
      if (message.id === undefined) continue;
      pending.get(message.id)?.(message.error ? { error: message.error.message } : message.result);
    }
  });

  let nextId = 1;
  const request = (method: string, params: object): Promise<unknown> => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolveResult, reject) => {
      const timer = setTimeout(() => {
        const why = exited === undefined ? 'no answer within 10 s' : `the process exited with code ${exited}`;
        reject(new CheckFailed(`${name}: ${label} did not answer ${method}: ${why}\n${stderr()}`));
      }, 10_000);
      pending.set(id, (result) => {
        clearTimeout(timer);
        if (result !== null && typeof result === 'object' && 'error' in result) {
          reject(new CheckFailed(`${name}: ${label} answered ${method} with an error: ${String(result.error)}\n${stderr()}`));
        }
        resolveResult(result);
      });
    });
  };

  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name, version: '0.0.0' },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const { tools } = (await request('tools/list', {})) as { tools: { name: string }[] };
  const call = (await request('tools/call', { name: 'list_sessions', arguments: {} })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  const sessions = call.content.map((part) => part.text).join('\n');
  if (call.isError) fail(`${label}'s list_sessions failed, so it did not reach the daemon`, sessions);
  child.kill();
  return { tools: tools.map((tool) => tool.name).sort(), sessions };
}

async function check(): Promise<void> {
  if (!existsSync(join(packageDir, 'dist/cli.js'))) fail('no dist/cli.js. Run `pnpm --filter whystate build` first.');

  // pnpm pack, not npm pack: it turns workspace: versions into real ones, as publishing does.
  run('pnpm pack', 'pnpm', ['pack', '--pack-destination', scratch], packageDir);
  const tarball = packedTarball(scratch);

  const packed = JSON.parse(run('reading the packed package.json', 'tar', ['-xzOf', tarball, 'package/package.json'], scratch)) as Record<
    string,
    Record<string, string> | undefined
  >;
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const leaked = Object.keys(packed[field] ?? {}).filter((dependency) => dependency.startsWith('@whystate/'));
    if (leaked.length > 0) fail(`the packed package.json lists ${leaked.join(', ')} in ${field}; workspace packages must be bundled into dist/`);
  }

  const project = join(scratch, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'scratch', private: true, type: 'module' }));
  run('npm install of the tarball', 'npm', ['install', '--no-audit', '--no-fund', tarball], project);
  if (existsSync(join(project, 'node_modules/@whystate'))) fail('installing the tarball installed a @whystate/* package');

  const bin = join(project, 'node_modules/.bin/whystate');
  if (!existsSync(bin)) fail('the installed package has no whystate bin');

  const port = await startDaemon(bin, project);
  console.log(`${name}: the installed daemon started on port ${port}`);

  const installed = await askMcp('the installed whystate mcp', bin, ['mcp', '--port', String(port)], project);
  const source = await askMcp(
    'whystate mcp from source',
    process.execPath,
    ['--conditions=source', join(packageDir, 'src/cli.ts'), 'mcp', '--port', String(port)],
    packageDir,
  );
  if (installed.tools.length === 0) fail('the installed whystate mcp lists no tools');
  if (installed.tools.join() !== source.tools.join()) {
    fail('the installed whystate mcp lists other tools than the sources', `installed: ${installed.tools.join(', ')}\nsource:    ${source.tools.join(', ')}`);
  }
  console.log(`${name}: the installed whystate mcp reached the daemon and lists ${installed.tools.join(', ')}`);
}

function packedTarball(dir: string): string {
  const version = (JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version: string }).version;
  const tarball = join(dir, `whystate-${version}.tgz`);
  if (!existsSync(tarball)) fail(`pnpm pack did not write ${tarball}`);
  return tarball;
}

try {
  await check();
} catch (error) {
  console.error(error instanceof CheckFailed ? error.message : error);
  process.exitCode = 1;
} finally {
  for (const child of children) child.kill();
  rmSync(scratch, { recursive: true, force: true });
}
