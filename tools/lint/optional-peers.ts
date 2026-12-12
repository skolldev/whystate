// Fails if a published package lists a peer dependency, other than the ones
// every app using whystate has, that isn't marked optional. An app without,
// say, `@angular/router` must still install, build and run (CODING_STANDARDS.md).
// Run by `pnpm lint`.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** The peers every whystate app has, so they may be required. `@angular/core` itself requires `rxjs`. */
const REQUIRED_PEERS = new Set(['@angular/core', '@ngrx/signals', 'rxjs']);

interface PackageJson {
  name?: string;
  private?: boolean;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const packagesDir = 'packages';
const problems: string[] = [];

for (const dir of readdirSync(packagesDir)) {
  const file = join(packagesDir, dir, 'package.json');
  if (!existsSync(file)) continue;
  const pkg = JSON.parse(readFileSync(file, 'utf8')) as PackageJson;
  if (pkg.private === true) continue;
  for (const peer of Object.keys(pkg.peerDependencies ?? {})) {
    if (REQUIRED_PEERS.has(peer) || pkg.peerDependenciesMeta?.[peer]?.optional === true) continue;
    problems.push(
      `${file}: peer dependency ${peer} must be marked optional under peerDependenciesMeta. ` +
        `Only ${[...REQUIRED_PEERS].join(' and ')} may be required peers.`,
    );
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
