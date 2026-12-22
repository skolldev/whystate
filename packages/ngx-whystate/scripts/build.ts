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
  if (protocol.error) console.error(`build: could not run pnpm: ${protocol.error.message}`);
  console.error('build: building @whystate/protocol failed, so ngx-whystate was not built.');
  process.exit(protocol.status ?? 1);
}

const ng = spawnSync(join('node_modules', '.bin', 'ng'), ['build', 'ngx-whystate'], { stdio: 'inherit', shell });
if (ng.status !== 0) process.exit(ng.status ?? 1);

const { version, dependencies, peerDependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as {
  version: string;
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
  target: 'es2022',
  conditions: ['source'],
  define: { NGX_WHYSTATE_VERSION: JSON.stringify(version) },
  external: Object.keys({ ...dependencies, ...peerDependencies }).flatMap((name) => [name, `${name}/*`]),
  sourcemap: true,
  treeShaking: false,
  logLevel: 'warning',
});

if (!readFileSync(bundle, 'utf8').includes(JSON.stringify(version))) {
  console.error(`build: ${bundle} does not hold version ${version}, so an app could not say which version it runs.`);
  process.exit(1);
}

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
