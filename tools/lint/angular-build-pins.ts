import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

interface Override {
  selector: string;
  version: string;
}

interface PackageJson {
  version?: string;
  dependencies?: Record<string, string>;
}

const workspaceFile = process.argv[2] || 'pnpm-workspace.yaml';
const buildManifest =
  process.argv[3] || createRequire(resolve('packages/demo/package.json')).resolve('@angular/build/package.json');

const build = JSON.parse(readFileSync(buildManifest, 'utf8')) as PackageJson;
const pins = build.dependencies ?? {};
const builderLabel = `@angular/build ${build.version ?? '(unknown version)'} (${buildManifest})`;
const problems: string[] = [];
const overrides = readOverrides(workspaceFile, problems);
if (overrides.length === 0 && problems.length === 0) {
  problems.push(`${workspaceFile}: has no top-level overrides map of \`key: value\` lines; expected the overrides of ${builderLabel}'s pins there`);
}
for (const { selector, version } of overrides) {
  const name = packageName(selector);
  const pin = Object.hasOwn(pins, name) ? pins[name] : undefined;
  if (pin === undefined) {
    problems.push(`${workspaceFile}: override ${selector} names ${name}, which ${builderLabel} doesn't depend on; remove the override`);
  } else if (version !== pin) {
    problems.push(`${workspaceFile}: override ${selector} is ${version}, but ${builderLabel} pins ${name} ${pin}; change it to ${pin}`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}

function readOverrides(file: string, problems: string[]): Override[] {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((line) => /^overrides:(\s+#.*)?\s*$/.test(line));
  if (start === -1) return [];
  const entries: Override[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (!/^\s/.test(line)) break;
    const match = /^\s+(['"]?)(.+?)\1:\s*(['"]?)(.+?)\3(\s+#.*)?\s*$/.exec(line);
    if (match === null) {
      problems.push(`${file}: can't read override line \`${line.trim()}\`; write each override as a flat \`key: value\` line`);
      continue;
    }
    entries.push({ selector: match[2]!, version: match[4]! });
  }
  return entries;
}

function packageName(selector: string): string {
  const target = selector.slice(selector.lastIndexOf('>') + 1);
  const at = target.indexOf('@', 1);
  return at === -1 ? target : target.slice(0, at);
}
