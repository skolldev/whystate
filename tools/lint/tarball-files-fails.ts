// Proves that the tarball-contents check (tarball-files.ts), which both
// packed-install checks use, can fail: runs it on a fixture tarball with no
// LICENSE or README.md and fails unless it reports both, then on one that holds
// both and fails unless it reports none, so a check that reports everything
// missing doesn't pass either. The packed-install checks themselves rebuild their
// package first, so deleting a build output can't prove this; and `pnpm pack`
// adds the workspace root's LICENSE on its own. Runs offline, by `pnpm lint`.
// The fixtures are tarballs `npm pack` wrote, from a package.json alone and from
// one with a LICENSE and README.md.
// Then it proves the same of the packed package.json check: runs
// releaseManifestProblems() on fixture package.jsons with a wrong
// repository.url, with no repository.directory, and on a pair at different
// versions, and fails unless each is reported, naming the package and the
// field; then on a valid pair, and fails unless nothing is.
import { join } from 'node:path';
import { missingFiles, readPackedFile, releaseManifestProblems, repositoryUrl, type PackedPackage } from './tarball-files.ts';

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

// The fixture tarballs' package.json is readable, so the checks can read a packed one.
const packedName = (JSON.parse(readPackedFile(cases[0]!.tarball, 'package.json') ?? '{}') as { name?: unknown }).name;
if (typeof packedName !== 'string') failures.push(`${cases[0]!.tarball}: readPackedFile() found no package.json with a name`);
if (readPackedFile(cases[0]!.tarball, 'LICENSE') !== undefined) failures.push(`${cases[0]!.tarball}: readPackedFile() read a LICENSE it doesn't hold`);

const manifest = (name: string, folder: string, version = '0.2.0', repository: object = { type: 'git', url: repositoryUrl, directory: folder }): PackedPackage => ({
  folder,
  manifest: { name, version, repository },
});
const whystate = manifest('whystate', 'packages/whystate');
const ngx = manifest('ngx-whystate', 'packages/ngx-whystate');
// Each expected problem is matched by the words it must hold: the package and the field.
const manifestCases: { label: string; packages: PackedPackage[]; expected: string[][] }[] = [
  {
    label: 'a wrong repository.url',
    packages: [manifest('whystate', 'packages/whystate', '0.2.0', { type: 'git', url: 'git+https://github.com/someone/fork.git', directory: 'packages/whystate' }), ngx],
    expected: [['whystate', 'repository.url']],
  },
  {
    label: 'no repository.directory',
    packages: [whystate, manifest('ngx-whystate', 'packages/ngx-whystate', '0.2.0', { type: 'git', url: repositoryUrl })],
    expected: [['ngx-whystate', 'repository.directory']],
  },
  {
    label: 'different versions',
    packages: [whystate, manifest('ngx-whystate', 'packages/ngx-whystate', '0.3.0')],
    expected: [['version', 'whystate', 'ngx-whystate', '0.2.0', '0.3.0']],
  },
  { label: 'a valid pair', packages: [whystate, ngx], expected: [] },
];
for (const { label, packages, expected } of manifestCases) {
  const problems = releaseManifestProblems(packages);
  const reported = expected.every((words) => problems.some((problem) => words.every((word) => problem.includes(word))));
  if (problems.length !== expected.length || !reported) {
    failures.push(`package.jsons with ${label}: expected ${expected.length} problem(s) naming ${JSON.stringify(expected)}, got ${JSON.stringify(problems)}`);
  }
}

if (failures.length > 0) {
  console.error('The tarball checks did not report what the fixtures lack:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
