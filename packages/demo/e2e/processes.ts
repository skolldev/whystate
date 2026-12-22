import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Page } from '@playwright/test';
import { APP_SOCKET_PATH, DAEMON_HOST } from '@whystate/protocol';

const require = createRequire(import.meta.url);

export const cli = [process.execPath, '--conditions=source', join(dirname(require.resolve('whystate/package.json')), 'src', 'cli.ts')] as const;

export const servePattern = /Local:\s+http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)/;
export const daemonPattern = /listening on http:\/\/127\.0\.0\.1:(\d+)/;

export const daemonUrl = (port: number): string => `ws://${DAEMON_HOST}:${port}${APP_SOCKET_PATH}`;

export function readPort(child: ChildProcess, pattern: RegExp): Promise<number> {
  return new Promise((resolve, reject) => {
    createInterface({ input: child.stdout! }).on('line', (line) => {
      // eslint-disable-next-line no-control-regex
      const match = pattern.exec(line.replace(/\x1b\[[0-9;]*m/g, ''));
      if (match) resolve(Number(match[1]));
    });
    child.once('exit', (code) => reject(new Error(`${child.spawnargs.join(' ')} exited with code ${code} before listening`)));
  });
}

export function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill();
  });
}

export async function sourceOf(page: Page, frame: string): Promise<string | undefined> {
  const [, url, line] = /\(?(https?:\/\/[^\s()]+):(\d+):\d+\)?$/.exec(frame.trim()) ?? [];
  if (url === undefined) return undefined;
  const lines = (await (await page.request.get(url)).text()).split('\n').slice(0, Number(line));
  return lines.findLast((text) => text.startsWith('// '))?.slice('// '.length);
}
