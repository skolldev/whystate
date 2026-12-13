// Fails if the packed whystate package doesn't work where a user installs it.
// Packs it, installs the tarball with npm into a temporary project outside the
// workspace, starts the daemon from there, connects `whystate mcp` to it and
// checks the tools it lists. The expected tool list comes from the CLI's
// sources, so a new tool needs no change here. The tarball must also hold
// LICENSE and README.md at its root, and its package.json the repository npm's
// provenance needs and the same version as ngx-whystate.
// Builds the package first. Run by CI after `pnpm check` (docs/agents/testing.md).
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { missingFiles, readPackedFile, releaseManifestProblems } from '../../../tools/lint/tarball-files.ts';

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
  if (result.error) fail(`${step} failed: ${command} did not run: ${result.error.message}`);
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

/**
 * Speaks MCP over stdio to a `whystate mcp` process, by hand, so the check
 * needs nothing installed beyond the package under test. Returns the names of
 * the tools it lists, after a `list_sessions` call proves it reaches the daemon.
 */
async function listTools(label: string, command: string, args: string[], cwd: string): Promise<string[]> {
  const { child, stderr } = start(command, args, cwd);
  const pending = new Map<number, { answer: (message: JsonRpcAnswer) => void; abort: (why: string) => void }>();
  const abortAll = (why: string): void => {
    for (const { abort } of pending.values()) abort(why);
    pending.clear();
  };
  child.on('exit', (code, signal) => abortAll(`the process exited (${code ?? signal})`));
  let buffer = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let message: JsonRpcAnswer;
      try {
        message = JSON.parse(line) as JsonRpcAnswer;
      } catch {
        abortAll(`it wrote a line to stdout that isn't JSON-RPC: ${line}`);
        continue;
      }
      if (message.id === undefined) continue;
      pending.get(message.id)?.answer(message);
      pending.delete(message.id);
    }
  });

  let nextId = 1;
  const request = (method: string, params: object): Promise<unknown> => {
    const id = nextId++;
    return new Promise((resolveResult, reject) => {
      const failWith = (why: string): void => {
        clearTimeout(timer);
        reject(new CheckFailed(`${name}: ${label} did not answer ${method}: ${why}\n${stderr()}`));
      };
      const timer = setTimeout(() => {
        pending.delete(id);
        failWith('no answer within 10 s');
      }, 10_000);
      pending.set(id, {
        abort: failWith,
        answer: (message) => {
          if (message.error) return failWith(`it answered with an error: ${message.error.message}`);
          clearTimeout(timer);
          resolveResult(message.result);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  await request('initialize', {
    // An MCP protocol revision the SDK speaks; the server answers with the one it picks.
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name, version: '0.0.0' },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const { tools } = (await request('tools/list', {})) as { tools?: { name: string }[] };
  const call = (await request('tools/call', { name: 'list_sessions', arguments: {} })) as {
    isError?: boolean;
    content?: { text?: string }[];
  };
  if (call.isError || !call.content) {
    fail(`${label}'s list_sessions failed, so it did not reach the daemon`, JSON.stringify(call));
  }
  child.kill();
  return (tools ?? []).map((tool) => tool.name).sort();
}

interface JsonRpcAnswer {
  id?: number;
  result?: unknown;
  error?: { message: string };
}

async function check(): Promise<void> {
  // Build first, so the tarball holds what the sources say, even after a local edit.
  run('pnpm build', 'pnpm', ['run', 'build'], packageDir);

  // pnpm pack, not npm pack: it turns workspace: versions into real ones, as publishing does.
  run('pnpm pack', 'pnpm', ['pack', '--pack-destination', scratch], packageDir);
  const tarball = packedTarball(scratch);

  // The build copies them from the repo root; MIT needs the notice, and npm shows the README.
  const missing = missingFiles(tarball, ['LICENSE', 'README.md']);
  if (missing.length > 0) fail(`the whystate tarball has no ${missing.join(' or ')} at its root`);

  const packedJson = readPackedFile(tarball, 'package.json');
  if (packedJson === undefined) fail('the whystate tarball has no package.json');
  const packed = JSON.parse(packedJson) as Record<string, Record<string, string> | undefined>;
  // ngx-whystate is packed by its own half; packing keeps the version, so its source's is the one it publishes.
  const releaseProblems = releaseManifestProblems([
    { folder: 'packages/whystate', manifest: packed },
    { folder: 'packages/ngx-whystate', manifest: JSON.parse(readFileSync(join(packageDir, '../ngx-whystate/package.json'), 'utf8')) },
  ]);
  if (releaseProblems.length > 0) fail('the packed package.json would fail the release', releaseProblems.join('\n'));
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

  const installedTools = await listTools('the installed whystate mcp', bin, ['mcp', '--port', String(port)], project);
  const sourceTools = await listTools(
    'whystate mcp from source',
    process.execPath,
    ['--conditions=source', join(packageDir, 'src/cli.ts'), 'mcp', '--port', String(port)],
    packageDir,
  );
  if (installedTools.length === 0) fail('the installed whystate mcp lists no tools');
  if (installedTools.join() !== sourceTools.join()) {
    fail('the installed whystate mcp lists other tools than the sources', `installed: ${installedTools.join(', ')}\nsource:    ${sourceTools.join(', ')}`);
  }
  console.log(`${name}: the installed whystate mcp reached the daemon and lists ${installedTools.join(', ')}`);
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
