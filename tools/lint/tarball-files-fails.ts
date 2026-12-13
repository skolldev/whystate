// Proves that the tarball-contents check (tarball-files.ts), which both
// packed-install checks use, can fail: runs it on a fixture tarball with no
// LICENSE or README.md and fails unless it reports both, then on one that holds
// both and fails unless it reports none, so a check that reports everything
// missing doesn't pass either. The packed-install checks themselves rebuild their
// package first, so deleting a build output can't prove this; and `pnpm pack`
// adds the workspace root's LICENSE on its own. Runs offline, by `pnpm lint`.
// The fixtures are tarballs `npm pack` wrote, from a package.json alone and from
// one with a LICENSE and README.md.
import { join } from 'node:path';
import { missingFiles } from './tarball-files.ts';

const fixtures = join(import.meta.dirname, 'fixtures', 'tarballs');
const required = ['LICENSE', 'README.md'];
const cases = [
  { tarball: join(fixtures, 'no-license-or-readme.tgz'), expected: required },
  { tarball: join(fixtures, 'license-and-readme.tgz'), expected: [] },
];

const failures: string[] = [];
for (const { tarball, expected } of cases) {
  let missing: string[];
  try {
    missing = missingFiles(tarball, required);
  } catch (error) {
    failures.push(`${tarball}: the check threw ${error instanceof Error ? error.message : String(error)}`);
    continue;
  }
  if (missing.join() !== expected.join()) {
    failures.push(`${tarball}: expected missing [${expected.join(', ')}], got [${missing.join(', ')}]`);
  }
}

if (failures.length > 0) {
  console.error('The tarball-contents check did not report what the fixtures lack:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
