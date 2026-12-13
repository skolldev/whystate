// Checks that every shell script parses: runs `bash -n` on each `*.sh` in a
// directory, `scripts` by default, and exits 1 naming each one that doesn't.
// Agents edit these scripts without being able to run them (the WSL wizard needs
// sudo on the host), so a syntax error would otherwise reach a person first.
// Run by `pnpm lint`. Without a working `bash` on PATH, as on a Windows host
// (where WSL's bash.exe may be there with no distro behind it), it says it
// skipped and exits 0. Takes the directory as its argument;
// `shell-syntax-fails.ts` runs it on a fixture to prove it can fail, and matches
// the start of each problem message, so keep the two in step.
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
  // The script goes in on stdin, not as a path, so a bash that sees another
  // filesystem (WSL's bash.exe on Windows) still reads it.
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
