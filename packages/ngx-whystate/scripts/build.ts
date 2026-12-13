// Builds ngx-whystate into dist/, the folder that is packed and published.
// First it builds @whystate/protocol with its own build script: ng build reads
// the protocol's types from packages/protocol/dist, and without them fails
// with misleading errors, such as `never` types in connection.ts. So the
// library builds on its own in a fresh checkout, not only through pnpm -r.
// The Angular CLI's library build (ng-packagr) leaves every bare import
// external, so its bundle still imports @whystate/protocol, which is never
// published (#81). esbuild then bundles the protocol into it from its sources,
// keeping every peer and npm dependency external. The protocol is a
// devDependency, so the packed package.json doesn't list it.
// Last, it copies the repo root's LICENSE and README.md into dist/, the package
// root, so the root files stay their only source.
import { spawnSync } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

process.chdir(resolve(import.meta.dirname, '..'));

const bundle = 'dist/fesm2022/ngx-whystate.mjs';
const types = 'dist/types/ngx-whystate.d.ts';

const shell = process.platform === 'win32';

const protocol = spawnSync('pnpm', ['--dir', join('..', 'protocol'), 'run', 'build'], { stdio: 'inherit', shell });
if (protocol.status !== 0) {
  // No status and an error: pnpm itself couldn't be started, so say why.
  if (protocol.error) console.error(`build: could not run pnpm: ${protocol.error.message}`);
  console.error('build: building @whystate/protocol failed, so ngx-whystate was not built.');
  process.exit(protocol.status ?? 1);
}

const ng = spawnSync(join('node_modules', '.bin', 'ng'), ['build', 'ngx-whystate'], { stdio: 'inherit', shell });
if (ng.status !== 0) process.exit(ng.status ?? 1);

const { dependencies, peerDependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as {
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
};

await build({
  entryPoints: [bundle],
  outfile: bundle,
  allowOverwrite: true,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  // ES2022, as the library build emits: esbuild must not lower anything.
  target: 'es2022',
  conditions: ['source'],
  // A package and its subpaths, such as @ngrx/signals/events.
  external: Object.keys({ ...dependencies, ...peerDependencies }).flatMap((name) => [name, `${name}/*`]),
  // Reads the library build's source map, so the new one still points at the library's sources.
  sourcemap: true,
  // Like the library build's own bundle: the app's build drops what it doesn't use.
  treeShaking: false,
  logLevel: 'warning',
});

// The types aren't bundled. Types that only internal declarations use leave a
// side-effect import of the protocol behind, which a .d.ts doesn't need. A
// type from the protocol in the public API must be declared in the library.
writeFileSync(types, readFileSync(types, 'utf8').replace(/^import ["']@whystate\/[^"']*["'];\r?\n/gm, ''));
const leaks = files('dist').filter((file) => !file.endsWith('.map') && readFileSync(file, 'utf8').includes('@whystate/'));
if (leaks.length > 0) {
  console.error(`build: ${leaks.join(', ')} still refer to a @whystate/* package, which is never published. Declare what the public API needs from it in ngx-whystate.`);
  process.exit(1);
}

for (const file of ['LICENSE', 'README.md']) copyFileSync(join('..', '..', file), join('dist', file));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}
