// Builds the whystate CLI into one file, dist/cli.js. Workspace packages such
// as @whystate/protocol are bundled in from their sources, because they are
// never published (#81); every package in `dependencies` stays external, an
// ordinary npm dependency of the published package.
// It also copies the repo root's LICENSE and README.md into the package folder,
// where npm always packs them; the copies are gitignored, the root files the
// only source.
import { copyFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

process.chdir(resolve(import.meta.dirname, '..'));

const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as {
  dependencies: Record<string, string>;
};

rmSync('dist', { recursive: true, force: true });
await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/cli.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  conditions: ['source'],
  // A package and its subpaths, such as @modelcontextprotocol/sdk/server/mcp.js.
  external: Object.keys(dependencies).flatMap((name) => [name, `${name}/*`]),
  logLevel: 'warning',
});

for (const file of ['LICENSE', 'README.md']) copyFileSync(join('..', '..', file), file);
