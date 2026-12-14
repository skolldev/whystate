// Checks that the `overrides` in pnpm-workspace.yaml equal the versions
// @angular/build pins: exits 1, naming each override to change and to what,
// unless every override names a package in @angular/build's `dependencies` and
// equals that entry. The overrides leave pnpm one candidate for those packages;
// with two, it hands peers to importers in an order that differs between runs,
// and CI's lockfile check fails on a lockfile nobody changed (#199). A bump of
// @angular/build that moves a pin must move the override with it.
// Run by `pnpm lint`. Takes the workspace file and @angular/build's
// package.json as its arguments, by default `pnpm-workspace.yaml` and the
// @angular/build installed for `packages/demo`; `angular-build-pins-fails.ts`
// runs it on a fixture to prove it can fail, and matches the start of each
// problem message, so keep the two in step.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

interface PackageJson {
  version?: string;
  dependencies?: Record<string, string>;
}

const workspaceFile = process.argv[2] || 'pnpm-workspace.yaml';
const buildManifest =
  process.argv[3] || createRequire(resolve('packages/demo/package.json')).resolve('@angular/build/package.json');

const build = JSON.parse(readFileSync(buildManifest, 'utf8')) as PackageJson;
const pins = build.dependencies ?? {};
const builder = `@angular/build ${build.version ?? '(unknown version)'} (${buildManifest})`;
const overrides = readOverrides(workspaceFile);

const problems: string[] = [];
if (overrides.length === 0) {
  problems.push(`${workspaceFile}: has no overrides; expected one for each package ${builder} pins that has a peer`);
}
for (const { selector, version } of overrides) {
  const name = packageName(selector);
  const pin = pins[name];
  if (pin === undefined) {
    problems.push(`${workspaceFile}: override ${selector} names ${name}, which ${builder} doesn't depend on; remove the override`);
  } else if (version !== pin) {
    problems.push(`${workspaceFile}: override ${selector} is ${version}, but ${builder} pins ${name} ${pin}; change it to ${pin}`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}

/**
 * The entries of the top-level `overrides` map in a pnpm workspace file. Reads
 * only the flat `key: value` lines pnpm-workspace.yaml uses, quoted or not, so
 * the lint needs no YAML parser, and throws on any other line in the map.
 */
function readOverrides(file: string): { selector: string; version: string }[] {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((line) => /^overrides:\s*(#.*)?$/.test(line));
  if (start === -1) return [];
  const entries: { selector: string; version: string }[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (!/^\s/.test(line)) break;
    const match = /^\s+(['"]?)(.+?)\1:\s*(['"]?)(.+?)\3\s*(#.*)?$/.exec(line);
    if (match === null) throw new Error(`${file}: can't read override line: ${line}`);
    entries.push({ selector: match[2]!, version: match[4]! });
  }
  return entries;
}

/** The package an override selector applies to: `chokidar@^6` and `foo>chokidar` both give `chokidar`. */
function packageName(selector: string): string {
  const target = selector.slice(selector.lastIndexOf('>') + 1);
  const at = target.indexOf('@', 1);
  return at === -1 ? target : target.slice(0, at);
}
