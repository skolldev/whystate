// Proves that the peer lint (optional-peers.ts) can fail: runs it on a fixture
// package that breaks both rules and fails unless the lint exits with 1 and
// names each problem. Without this, a refactor that made the lint find no
// sources, or miss subpath imports, would pass on every package unnoticed.
// Run by `pnpm lint`, after the lint itself.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const lint = join(import.meta.dirname, 'optional-peers.ts');
const fixtures = join(import.meta.dirname, 'fixtures', 'packages');
const fixture = join(fixtures, 'broken-peers');
const source = join(fixture, 'src', 'index.ts');

const run = spawnSync(process.execPath, [lint, fixtures], { encoding: 'utf8' });
const stderr = run.stderr ?? '';

const manifest = join(fixture, 'package.json');
const directImport = `${source}: imports 'optional-peer' statically`;
const expected = [
  directImport,
  `${source}: imports 'optional-peer/sub' statically`,
  `${manifest}: peer dependency disallowed-peer must be marked optional`,
];
const failures: string[] = [];
if (run.status !== 1) failures.push(`expected exit code 1, got ${run.status ?? run.signal ?? run.error?.message}`);
for (const line of expected) {
  if (!stderr.includes(line)) failures.push(`expected stderr to include: ${line}`);
}
// The fixture's `import type` from the same peer is allowed, so the direct import is reported once.
if (stderr.split(directImport).length - 1 > 1) failures.push(`expected the type-only import not to be reported`);
// @angular/core is one of the allowed required peers.
if (stderr.includes(`${manifest}: peer dependency @angular/core`)) failures.push(`expected the allowed peer @angular/core not to be reported`);

if (failures.length > 0) {
  console.error(`The peer lint did not fail as expected on ${fixtures}:`);
  for (const failure of failures) console.error(`- ${failure}`);
  console.error(`Its stderr was:\n${stderr}`);
  process.exit(1);
}
