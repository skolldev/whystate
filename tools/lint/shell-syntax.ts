import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const scriptsDir = process.argv[2] || 'scripts';

if (spawnSync('bash', ['-c', 'true']).status !== 0) {
  console.log(`shell-syntax: skipped, no working bash on PATH`);
  process.exit(0);
}

const scripts = readdirSync(scriptsDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.sh'))
  .map((entry) => join(scriptsDir, entry.name));

const problems: string[] = [];
for (const script of scripts) {
  const run = spawnSync('bash', ['-n'], { input: readFileSync(script), encoding: 'utf8' });
  if (run.status !== 0) {
    const reason = (run.stderr ?? '').trim() || `exit code ${run.status ?? run.signal ?? run.error?.message}`;
    problems.push(`${script}: does not parse with bash -n:\n${reason}`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
