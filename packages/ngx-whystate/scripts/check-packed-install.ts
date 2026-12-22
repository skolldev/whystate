import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from '../../../tools/lint/commands.ts';
import { missingFiles, packedManifestProblems } from '../../../tools/lint/tarball-files.ts';

const name = 'check-packed-install';
const packageDir = resolve(import.meta.dirname, '..');
const productionCheck = resolve(packageDir, '../demo/scripts/check-production-build.ts');
const stackCheck = resolve(packageDir, '../demo/scripts/check-trimmed-stack.ts');
const scratch = mkdtempSync(join(tmpdir(), 'ngx-whystate-packed-'));
const docFiles = ['LICENSE', 'README.md'];

class CheckFailed extends Error {}

function fail(step: string, detail = ''): never {
  throw new CheckFailed(`${name}: ${step}${detail ? `\n${detail.trim()}` : ''}`);
}

function run(step: string, command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NG_CLI_ANALYTICS: 'false' },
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

function writeApp(project: string, tarball: string, source: Manifest): void {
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
      cli: { analytics: false, cache: { environment: 'all' } },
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
            serve: { builder: '@angular/build:dev-server', options: { buildTarget: 'app:build:development' } },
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
    'src/counter.store.ts': `
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { withWhyState } from 'ngx-whystate';

export const CounterStore = signalStore(
  { providedIn: 'root' },
  withState({ count: 0, secret: '' }),
  withMethods((store) => ({ increment: () => patchState(store, { count: store.count() + 1 }) })),
  withWhyState('counter', { exclude: ['secret'] }),
);
`,
    'src/main.ts': `
import { Component, inject } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { provideWhyState } from 'ngx-whystate';
import { CounterStore } from './counter.store';

@Component({ selector: 'app-root', template: '<button (click)="store.increment()">{{ store.count() }}</button>' })
class App {
  protected readonly store = inject(CounterStore);
}

const url = new URLSearchParams(location.search).get('daemon') ?? undefined;

bootstrapApplication(App, { providers: [provideRouter([]), provideWhyState({ url })] }).catch((error: unknown) => console.error(error));
`,
  };
  for (const [file, content] of Object.entries(app)) {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), content);
  }
}

function check(): void {
  run('pnpm build', 'pnpm', ['--filter', 'ngx-whystate...', 'run', 'build'], packageDir);

  run('npm pack', 'npm', ['pack', '--pack-destination', scratch], join(packageDir, 'dist'));
  const source = readJson(join(packageDir, 'package.json'));
  const tarball = join(scratch, `ngx-whystate-${source.version}.tgz`);
  if (!existsSync(tarball)) fail(`npm pack did not write ${tarball}`);

  const missing = missingFiles(tarball, docFiles);
  if (missing.length > 0) fail(`the ngx-whystate tarball has no ${missing.join(' or ')} at its root`);

  const releaseProblems = packedManifestProblems(tarball, 'packages/ngx-whystate', {
    folder: 'packages/whystate',
    manifest: readJson(join(packageDir, '../whystate/package.json')),
  });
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
  const leaks = files(installed).filter(
    (file) => !file.endsWith('.map') && !docFiles.includes(basename(file)) && readFileSync(file, 'utf8').includes('@whystate/'),
  );
  if (leaks.length > 0) fail(`the installed package still refers to a @whystate/* package in ${leaks.join(', ')}`);

  const ng = join(project, 'node_modules/.bin/ng');
  run('the development build of the minimal app', ng, ['build', '--configuration', 'development', '--output-path', 'dist-dev'], project);
  const devScripts = files(join(project, 'dist-dev/browser')).filter((file) => file.endsWith('.js'));
  if (!devScripts.some((file) => readFileSync(file, 'utf8').includes('store-created'))) {
    fail('the development build of the minimal app holds no whystate code, so the production check proves nothing');
  }
  console.log(`${name}: the minimal app builds in development with whystate in it`);
  console.log(run('the stack check of the served minimal app', process.execPath, ['--conditions=source', stackCheck], project).trim());

  run('the production build of the minimal app', ng, ['build', '--configuration', 'production'], project);
  console.log(run('the production build check', process.execPath, [productionCheck], project).trim());
}

try {
  check();
} catch (error) {
  console.error(error instanceof CheckFailed ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
