import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser } from '@playwright/test';
import { spawn, spawnSync } from '../../../tools/lint/commands.ts';
import { sourceOf } from '../e2e/frames.ts';
import { cli, daemonPattern, daemonUrl, readPort, servePattern, stop } from '../e2e/processes.ts';

const name = 'check-trimmed-stack';
const storeSource = 'src/counter.store.ts';
const timeout = 60_000;
const project = process.cwd();
const children: ChildProcess[] = [];
let launching: Promise<Browser> | undefined;

function start(args: readonly string[]): ChildProcess {
  const child = spawn(process.execPath, args, { cwd: project, env: { ...process.env, NG_CLI_ANALYTICS: 'false' } });
  children.push(child);
  child.stderr.pipe(process.stderr);
  return child;
}

function query(port: number, tool: string, ...args: string[]): unknown {
  const result = spawnSync(cli[0], [...cli.slice(1), 'query', tool, ...args, '--port', String(port)], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.status !== 0) throw new Error(`whystate query ${tool} failed: ${result.error?.message ?? result.stderr}`);
  return JSON.parse(result.stdout);
}

async function changeId(port: number): Promise<number> {
  const deadline = Date.now() + 15_000;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      last = query(port, 'list_entries');
      const change = (last as { entries: { id: number; kind: string }[] }).entries.find((entry) => entry.kind === 'change');
      if (change) return change.id;
    } catch (error) {
      last = error instanceof Error ? error.message : error;
    }
    await sleep(200);
  }
  throw new Error(`the daemon recorded no change after the click: ${JSON.stringify(last)}`);
}

async function cleanUp(): Promise<void> {
  for (const child of children) child.stderr?.unpipe(process.stderr);
  const browser = await launching?.catch(() => undefined);
  await browser?.close();
  await Promise.all(children.map(stop));
}

async function check(): Promise<void> {
  const [daemonPort, appPort] = await Promise.all([
    readPort(start([...cli.slice(1), '--port', '0']), daemonPattern),
    readPort(start([join(project, 'node_modules/@angular/cli/bin/ng.js'), 'serve', '--port', '0']), servePattern),
  ]);
  launching = chromium.launch({ timeout: 30_000 });
  const browser = await launching;
  const page = await browser.newPage();
  await page.goto(`http://localhost:${appPort}/?daemon=${encodeURIComponent(daemonUrl(daemonPort))}`);
  await page.getByRole('button').click();

  const id = await changeId(daemonPort);
  const { stack } = query(daemonPort, 'get_entry', '--id', String(id)) as { stack?: string };
  const frames = (stack ?? '').split('\n').filter((frame) => frame.trim() !== '');
  if (frames.length === 0) throw new Error('the change has no stack');
  const sources = await Promise.all(frames.map((frame) => sourceOf(page, frame)));
  if (sources[0] !== storeSource) throw new Error(`the stack starts in ${sources[0] ?? 'an unknown file'}, not in ${storeSource}:\n${stack}`);
  const foreign = sources.findIndex((source) => !source?.startsWith('src/'));
  if (foreign !== -1) throw new Error(`the stack holds a frame that isn't the app's: ${frames[foreign]!.trim()}\n${stack}`);
  console.log(`${name}: the stack of a change in the served app starts in ${storeSource} and holds only the app's frames`);
}

const expired = new AbortController();
try {
  await Promise.race([
    check(),
    sleep(timeout, undefined, { signal: expired.signal }).then(() => {
      throw new Error(`not finished within ${timeout / 1000} s`);
    }),
  ]);
} catch (error) {
  console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  expired.abort();
  await cleanUp();
}
