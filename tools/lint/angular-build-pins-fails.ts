// Proves that the pin lint (angular-build-pins.ts) can fail: runs it on a
// fixture workspace file whose sass override is behind the fixture
// @angular/build's pin, and fails unless the lint exits with 1, says to change
// sass to the pin and to remove each override of a package @angular/build
// doesn't depend on, even one named like a key every object inherits, and names
// neither of the overrides that match. Without this, a refactor that made the
// lint read no overrides would pass unnoticed.
// Run by `pnpm lint`, after the lint itself.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const lint = join(import.meta.dirname, 'angular-build-pins.ts');
const fixtures = join(import.meta.dirname, 'fixtures', 'pins');
const workspace = join(fixtures, 'workspace.yaml');
const manifest = join(fixtures, 'angular-build-package.json');

const run = spawnSync(process.execPath, [lint, workspace, manifest], { encoding: 'utf8' });
const stderr = run.stderr ?? '';

const expected = [
  `${workspace}: override sass is 1.100.0, but @angular/build 22.3.1`,
  `pins sass 1.108.2; change it to 1.108.2`,
  `${workspace}: override left-pad names left-pad`,
  `${workspace}: override constructor names constructor`,
];
const unexpected = [`${workspace}: override sass-embedded`, `${workspace}: override chokidar@^6`];
const failures: string[] = [];
if (run.status !== 1) failures.push(`expected exit code 1, got ${run.status ?? run.signal ?? run.error?.message}`);
for (const line of expected) {
  if (!stderr.includes(line)) failures.push(`expected stderr to include: ${line}`);
}
for (const line of unexpected) {
  if (stderr.includes(line)) failures.push(`expected stderr not to include: ${line}`);
}

if (failures.length > 0) {
  console.error(`The pin lint did not fail as expected on ${workspace}:`);
  for (const failure of failures) console.error(`- ${failure}`);
  console.error(`Its stderr was:\n${stderr}`);
  process.exit(1);
}
