// Proves that the shell syntax lint (shell-syntax.ts) can fail: runs it on a
// fixture script that doesn't parse and fails unless the lint exits with 1 and
// names the script. Without this, a refactor that made the lint find no scripts,
// or ignore bash's exit code, would pass unnoticed.
// Run by `pnpm lint`, after the lint itself. Without `bash` on PATH the lint
// skips, so this skips too.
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
