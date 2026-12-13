// Starts a command the same way on Windows and Linux, for both packed-install
// checks (packages/*/scripts/check-packed-install.ts). On Windows, pnpm, npm
// and every node_modules/.bin command are batch-file shims (`pnpm.cmd`), which
// Node's spawn can't start without a shell. Here they run through cmd.exe with
// every argument quoted and escaped, so no argument is ever read as shell
// syntax. Elsewhere the command and its arguments go to spawn unchanged.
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

/** Runs `command` to completion; spawnSync's options and result. */
export function spawnSync(command: string, args: readonly string[], options: SpawnSyncOptions & { encoding: BufferEncoding }) {
  const shim = windowsCommand(command, args, options.cwd);
  return nodeSpawnSync(shim.command, shim.args, { ...options, windowsVerbatimArguments: shim.verbatim });
}

/** Starts `command` with piped stdio; stop it with `stop`, which on Windows also ends what a shim started. */
export function spawn(command: string, args: readonly string[], options: SpawnOptions = {}) {
  const shim = windowsCommand(command, args, options.cwd);
  return nodeSpawn(shim.command, shim.args, { ...options, stdio: 'pipe', windowsVerbatimArguments: shim.verbatim });
}

/**
 * Stops a process `spawn` started. On Windows a shim's process is cmd.exe, and
 * killing it would leave the program it started running, so the whole tree goes.
 */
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
  // cmd /s strips the outer quotes and runs the rest. Each shim passes its
  // arguments on with %*, which cmd parses a second time, so metacharacters
  // are escaped twice, as cross-spawn does for node_modules/.bin shims.
  const line = [escapeCommand(found), ...args.map(escapeArgument)].join(' ');
  return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
}

/** What Windows would run for `command`: a path, or a name looked up on PATH, with PATHEXT's extensions. */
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

// cmd's metacharacters, escaped with ^ outside quotes. The space is one too, so
// a quoted argument can't be split.
const metaChars = /([()\][%!^"`<>&|;, *?])/g;

function escapeCommand(command: string): string {
  return command.replace(metaChars, '^$1');
}

/** Quotes an argument for the program's own parser (CommandLineToArgvW), then escapes it for cmd, twice. */
function escapeArgument(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(metaChars, '^$1').replace(metaChars, '^$1');
}
