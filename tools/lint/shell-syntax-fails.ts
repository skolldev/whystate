import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

if (spawnSync('bash', ['-c', 'true']).status !== 0) {
  console.log(`shell-syntax-fails: skipped, no working bash on PATH`);
  process.exit(0);
}

const lint = join(import.meta.dirname, 'shell-syntax.ts');
const fixtures = join(import.meta.dirname, 'fixtures', 'scripts');
const fixture = join(fixtures, 'broken.sh');

const run = spawnSync(process.execPath, [lint, fixtures], { encoding: 'utf8' });
const stderr = run.stderr ?? '';

const expected = `${fixture}: does not parse with bash -n`;
const failures: string[] = [];
if (run.status !== 1) failures.push(`expected exit code 1, got ${run.status ?? run.signal ?? run.error?.message}`);
if (!stderr.includes(expected)) failures.push(`expected stderr to include: ${expected}`);

if (failures.length > 0) {
  console.error(`The shell syntax lint did not fail as expected on ${fixtures}:`);
  for (const failure of failures) console.error(`- ${failure}`);
  console.error(`Its stderr was:\n${stderr}`);
  process.exit(1);
}
