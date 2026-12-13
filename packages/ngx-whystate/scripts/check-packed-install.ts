// Fails if the packed ngx-whystate package doesn't work where a user installs
// it. Builds and packs it, installs the tarball with npm into a minimal Angular
// app outside the workspace that uses withWhyState() and provideWhyState(),
// with no @whystate/* package installed, and builds that app in development and
// production. The production build must hold no whystate code, by the demo's
// own check (scripts/check-production-build.ts). The tarball must hold LICENSE
// and README.md, and its package.json the repository npm's provenance needs and
// the same version as whystate.
// Run by CI after `pnpm check`, through `pnpm check:packed` (docs/agents/testing.md).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { missingFiles, readPackedFile, releaseManifestProblems } from '../../../tools/lint/tarball-files.ts';

const name = 'check-packed-install';
const packageDir = resolve(import.meta.dirname, '..');
const productionCheck = resolve(packageDir, '../demo/scripts/check-production-build.ts');
const scratch = mkdtempSync(join(tmpdir(), 'ngx-whystate-packed-'));
/** Copied from the repo root by the build; the tarball must hold them at its root. */
const docFiles = ['LICENSE', 'README.md'];

class CheckFailed extends Error {}

function fail(step: string, detail = ''): never {
  throw new CheckFailed(`${name}: ${step}${detail ? `\n${detail.trim()}` : ''}`);
}

/** Runs a command to completion, failing the check with its output if it fails. */
function run(step: string, command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NG_CLI_ANALYTICS: 'false' },
    shell: process.platform === 'win32',
  });
  if (result.error) fail(`${step} failed: ${command} did not run: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`${step} failed (${command} ${args.join(' ')}, exit ${result.status ?? result.signal})`, `${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

interface Manifest {
  version: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const readJson = (file: string): Manifest => JSON.parse(readFileSync(file, 'utf8')) as Manifest;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

/** The minimal app: one store with withWhyState(), provideWhyState() in the app config. */
function writeApp(project: string, tarball: string, source: Manifest): void {
  // The versions the library is built and tested against, so the app moves with them.
  const version = (dependency: string): string => {
    const range = source.devDependencies?.[dependency];
    if (!range) fail(`ngx-whystate's devDependencies have no ${dependency}, which the minimal app needs`);
    return range;
  };
  const dependencies = ['@angular/common', '@angular/compiler', '@angular/core', '@angular/platform-browser', '@angular/router', '@ngrx/signals', 'rxjs'];
  const devDependencies = ['@angular/build', '@angular/cli', '@angular/compiler-cli', 'typescript'];
  const app: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'scratch-app',
      private: true,
      type: 'module',
      dependencies: {
        ...Object.fromEntries(dependencies.map((dependency) => [dependency, version(dependency)])),
        'ngx-whystate': `file:${tarball}`,
      },
      devDependencies: Object.fromEntries(devDependencies.map((dependency) => [dependency, version(dependency)])),
    }),
    'angular.json': JSON.stringify({
      version: 1,
      cli: { analytics: false },
      projects: {
        app: {
          projectType: 'application',
          root: '',
          sourceRoot: 'src',
          architect: {
            build: {
              builder: '@angular/build:application',
              options: { browser: 'src/main.ts', index: 'src/index.html', tsConfig: 'tsconfig.json', outputPath: 'dist' },
              configurations: { production: {}, development: { optimization: false, extractLicenses: false, sourceMap: true } },
            },
          },
        },
      },
    }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'preserve',
        moduleResolution: 'bundler',
        strict: true,
        skipLibCheck: true,
        types: [],
      },
      angularCompilerOptions: { strictTemplates: true },
      files: ['src/main.ts'],
    }),
    'src/index.html': '<!doctype html><html><head><base href="/" /></head><body><app-root></app-root></body></html>',
    'src/main.ts': `
import { Component, inject } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from 'ngx-whystate';

const CounterStore = signalStore(
  { providedIn: 'root' },
  withState({ count: 0, secret: '' }),
  withMethods((store) => ({ increment: () => patchState(store, { count: store.count() + 1 }) })),
  withWhyState('counter', { exclude: ['secret'] }),
);

@Component({ selector: 'app-root', template: '<button (click)="store.increment()">{{ store.count() }}</button>' })
class App {
  protected readonly store = inject(CounterStore);
}

bootstrapApplication(App, { providers: [provideRouter([]), provideWhyState()] }).catch((error: unknown) => console.error(error));
`,
  };
  for (const [file, content] of Object.entries(app)) {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), content);
  }
}

function check(): void {
  // Build first, so the tarball holds what the sources say, even after a local edit.
  // `ngx-whystate...` takes the workspace packages its build needs along.
  run('pnpm build', 'pnpm', ['--filter', 'ngx-whystate...', 'run', 'build'], packageDir);

  // dist/ is the package: the library build writes its package.json there.
  run('npm pack', 'npm', ['pack', '--pack-destination', scratch], join(packageDir, 'dist'));
  const source = readJson(join(packageDir, 'package.json'));
  const tarball = join(scratch, `ngx-whystate-${source.version}.tgz`);
  if (!existsSync(tarball)) fail(`npm pack did not write ${tarball}`);

  // The build copies them from the repo root; MIT needs the notice, and npm shows the README.
  const missing = missingFiles(tarball, docFiles);
  if (missing.length > 0) fail(`the ngx-whystate tarball has no ${missing.join(' or ')} at its root`);

  const packedJson = readPackedFile(tarball, 'package.json');
  if (packedJson === undefined) fail('the ngx-whystate tarball has no package.json');
  // whystate is packed by its own half; packing keeps the version, so its source's is the one it publishes.
  const releaseProblems = releaseManifestProblems([
    { folder: 'packages/ngx-whystate', manifest: JSON.parse(packedJson) },
    { folder: 'packages/whystate', manifest: readJson(join(packageDir, '../whystate/package.json')) },
  ]);
  if (releaseProblems.length > 0) fail('the packed package.json would fail the release', releaseProblems.join('\n'));

  const project = join(scratch, 'app');
  writeApp(project, tarball, source);
  run('npm install of the tarball and Angular', 'npm', ['install', '--no-audit', '--no-fund'], project);
  if (existsSync(join(project, 'node_modules/@whystate'))) fail('installing the tarball installed a @whystate/* package');

  const installed = join(project, 'node_modules/ngx-whystate');
  const packed = readJson(join(installed, 'package.json'));
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    const leaked = Object.keys(packed[field] ?? {}).filter((dependency) => dependency.startsWith('@whystate/'));
    if (leaked.length > 0) fail(`the packed package.json lists ${leaked.join(', ')} in ${field}; the protocol must be bundled into dist/`);
  }
  const peers = (manifest: Manifest): string => JSON.stringify(Object.entries(manifest.peerDependencies ?? {}).sort());
  if (peers(packed) !== peers(source)) {
    fail('the packed peerDependencies differ from ngx-whystate/package.json', `packed: ${JSON.stringify(packed.peerDependencies)}\nsource: ${JSON.stringify(source.peerDependencies)}`);
  }
  // Source maps hold the sources, imports included, and the README names workspace
  // packages for contributors; only code and types count.
  const leaks = files(installed).filter(
    (file) => !file.endsWith('.map') && !docFiles.includes(basename(file)) && readFileSync(file, 'utf8').includes('@whystate/'),
  );
  if (leaks.length > 0) fail(`the installed package still refers to a @whystate/* package in ${leaks.join(', ')}`);

  const ng = join(project, 'node_modules/.bin/ng');
  run('the development build of the minimal app', ng, ['build', '--configuration', 'development', '--output-path', 'dist-dev'], project);
  const devScripts = files(join(project, 'dist-dev/browser')).filter((file) => file.endsWith('.js'));
  // Otherwise the production check below would pass on an app that never used the library.
  if (!devScripts.some((file) => readFileSync(file, 'utf8').includes('store-created'))) {
    fail('the development build of the minimal app holds no whystate code, so the production check proves nothing');
  }
  console.log(`${name}: the minimal app builds in development with whystate in it`);

  run('the production build of the minimal app', ng, ['build', '--configuration', 'production'], project);
  console.log(run('the production build check', process.execPath, [productionCheck], project).trim());
}

try {
  check();
} catch (error) {
  console.error(error instanceof CheckFailed ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
