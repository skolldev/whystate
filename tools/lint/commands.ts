import {
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptions,
} from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';

const windows = process.platform === 'win32';

export function spawnSync(command: string, args: readonly string[], options: SpawnSyncOptions & { encoding: BufferEncoding }) {
  const shim = windowsCommand(command, args, options.cwd);
  return nodeSpawnSync(shim.command, shim.args, { ...options, windowsVerbatimArguments: shim.verbatim });
}

export function spawn(command: string, args: readonly string[], options: SpawnOptions = {}) {
  const shim = windowsCommand(command, args, options.cwd);
  return nodeSpawn(shim.command, shim.args, { ...options, stdio: 'pipe', windowsVerbatimArguments: shim.verbatim });
}

export function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (windows && child.pid !== undefined) {
    nodeSpawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
  } else {
    child.kill();
  }
}

interface Resolved {
  command: string;
  args: string[];
  verbatim: boolean;
}

function windowsCommand(command: string, args: readonly string[], cwd: string | URL | undefined): Resolved {
  if (!windows) return { command, args: [...args], verbatim: false };
  const found = findOnPath(command, cwd === undefined ? process.cwd() : String(cwd));
  if (!found || !/\.(cmd|bat)$/i.test(found)) return { command: found ?? command, args: [...args], verbatim: false };
  const line = [escapeCommand(found), ...args.map(escapeArgument)].join(' ');
  return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

function findOnPath(command: string, cwd: string): string | undefined {
  const extensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = (base: string): string[] =>
    extensions.some((extension) => extname(base).toLowerCase() === extension.toLowerCase())
      ? [base]
      : extensions.map((extension) => base + extension);
  const hasPath = /[\\/]/.test(command);
  const dirs = hasPath ? [isAbsolute(command) ? '' : cwd] : (process.env.Path ?? process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const base = dir === '' ? command : resolve(join(dir, command));
    const hit = candidates(base).find((candidate) => existsSync(candidate));
    if (hit) return hit;
  }
  return undefined;
}

const metaChars = /([()\][%!^"`<>&|;, *?])/g;

function escapeCommand(command: string): string {
  return command.replace(metaChars, '^$1');
}

function escapeArgument(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(metaChars, '^$1').replace(metaChars, '^$1');
}
