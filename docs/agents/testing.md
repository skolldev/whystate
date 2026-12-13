# Testing

Read this before writing or changing a test. The seams themselves are defined in the parent specs' Testing Decisions: #1 for seams 1 and 2, #82 for seam 3. They are pre-agreed: test only at them.

## Seam 1: store method calls in, MCP answers out

Vitest with Angular TestBed, in `packages/ngx-whystate`. Examples: `src/whystate.spec.ts`, and `src/instances.spec.ts` for stores a `@Component` provides. Helpers: `src/testing/harness.ts`; `useSeamOne()` there is how a new spec starts.

- **Tests run through Angular's `@angular/build:unit-test` builder** (`ng test`, the `test` target in `angular.json`), with Vitest as its runner. The builder AOT-compiles the specs, so Angular decorators such as `@Component()`, and component templates, work. `pnpm test` calls it. Don't run `vitest` directly: it skips the Angular compiler, so `vitest.config.ts` is a stub that throws to say so.
- **Run one spec file, or one test,** from the repo root. `--include` takes a spec path relative to the package, and `--filter` a regex matched against the suite and test names:

  ```sh
  pnpm --filter ngx-whystate exec ng test --watch=false --include src/changes.spec.ts
  pnpm --filter ngx-whystate exec ng test --watch=false --include src/changes.spec.ts --filter 'keeps only the newest'
  ```
- **The builder owns test discovery and TestBed setup.** It finds `src/**/*.spec.ts` and calls `initTestEnvironment` itself. `vitest-base.config.ts` is its runner config: it only adds the environment, resolve conditions, isolation and timeouts. The builder defaults to `isolate: false`, one module graph for all spec files; the config turns isolation back on, as plain Vitest had it, so module state can't leak between spec files. `src/test-setup.ts` only swaps in `ws`.
- **A fresh daemon per test: start each spec file's `describe` with `const seam = useSeamOne()`** from the harness. Before each test it calls `startDaemon()`, which runs a real `whystate --port 0` process on a random free port, and `connectAgent(daemon.port)`, which connects a real MCP client to a real `whystate mcp` process. Then it puts `provideWhyState({ url: daemon.url })` into `TestBed.configureTestingModule`. After each test it resets TestBed and stops the agent and the daemon, so each test starts with an empty log. Tests reach them as `seam.daemon` and `seam.agent`. `connectAgent(port, { cwd })` starts a `whystate mcp` process in another working directory, against which `export_session` and `import_session` resolve relative paths (example: `src/export.spec.ts`). `runCli(args, { cwd })` runs a one-shot command such as `import <file>` and returns its exit code, stdout and stderr (example: `src/export.spec.ts`). Pass `{ provide: false }` to configure TestBed yourself, call `seam.restart({ maxEntries })` for a daemon started with other options, and `seam.reconnectAgent()` to restart the MCP server. A test that needs no daemon at first, like `src/offline.spec.ts`, starts its own with `startDaemon({ port })`.
- **The CLI runs from source.** The harness runs `node --conditions=source packages/whystate/src/cli.ts`, so workspace packages resolve to their TypeScript sources and no build is needed.
- **Outages are real too.** `startDaemon({ port })` starts a daemon on a port an app is already trying, for startup order and restarts; `linkTo(port)` puts a TCP link between app and daemon that `cut()` drops while the daemon keeps running. Example: `src/offline.spec.ts`. `src/sessions.spec.ts` opens a second tab with its own session.
- **Use `expect.poll` for anything an agent sees.** Changes reach the daemon asynchronously, so assert with `await expect.poll(() => agent.call('list_stores')).toMatchObject(...)`.
- **Assert on what an agent sees**: MCP tool results, never internals.
- **The daemon's checks on malformed app messages are not tested at seam 1**; they are reviewed by reading, under the branch rule in `CODING_STANDARDS.md`. Don't build a way to send raw app messages.
- **Match `list_changes` entries on `kind` as well as `id`, and take any `at` value from an entry you matched, never a hard-coded number.** A new kind of entry shifts every id after it. `seam.agent.entries(expected, args?)` polls `list_changes` until it matches and returns the entries, so a test takes ids for `at`, `since` and `get_change` from them; `ids()` compares a filtered result with entries it matched. Example: `src/changes.spec.ts`.
- **To simulate a reload, reset TestBed and open the app again** (`TestBed.resetTestingModule()`, then configure TestBed and inject the store anew). Expect no `destroyed` entry for the old instance, as with a real reload: the page goes away without destroying its stores. Example: `src/sessions.spec.ts`.

## Seam 2: the Playwright smoke test

One Playwright test, `packages/demo/e2e/smoke.spec.ts`, drives the demo app in a real browser with the daemon running, and asserts through a real MCP client that the changes are there with their causes and confidence levels. It proves the real WebSocket connection and the dev-mode wiring; everything else is seam 1's job.

- **Its fixtures start everything** (`e2e/fixtures.ts`): `ng serve --port 0` for the demo app in dev mode, a daemon (`whystate --port 0`) and a `whystate mcp` process, each from source, each on a random free port. The test opens the app with `?daemon=<the daemon's WebSocket URL>`, which the demo passes to `provideWhyState({ url })`. Playwright's `webServer` isn't used: it needs a fixed port.
- **Run it** with `pnpm --filter @whystate/demo test`, which runs Playwright under `node --conditions=source`, so the test, like the CLI it starts, reads workspace packages from their sources. It needs Chromium at the version the exact `@playwright/test` pin expects. CI installs it. The sandbox can't: `.sandcastle/lib/sandbox.mts` (`sandboxProvider`) decides where it finds browsers. It always mounts the host's `~/.cache/ms-playwright` read-only, if that folder exists, and sets `PLAYWRIGHT_BROWSERS_PATH` to it, whatever that variable says on the host. So host tooling, the wizard (`scripts/setup-wsl-host.sh`) included, must install browsers there and nowhere else. Bump the pin only together with the host's browsers: re-run the wizard's Playwright stage, which installs the revision the pin needs.
- **Take the page fixture last** in the test's arguments, so the page closes before the daemon stops; otherwise the app warns that it lost the daemon.
- **The production build check is not a test**: `pnpm --filter @whystate/demo build` runs `scripts/check-production-build.ts` after `ng build`, which fails if the bundle holds whystate code or a `WebSocket`.
- **The packed-install check is not a test either**: `pnpm check:packed` runs it for both published packages, one after the other. Each half builds its package first, and needs network for `npm install`, so it isn't part of `pnpm check`: CI runs it after `pnpm check`, then `npm publish --dry-run` for both packages.
  - `pnpm --filter whystate check:packed` runs `packages/whystate/scripts/check-packed-install.ts`, which packs `whystate`, installs the tarball with npm into a temporary project outside the workspace, starts the installed daemon, and connects the installed `whystate mcp` to it. It fails if the tarball has no `LICENSE` or `README.md` at its root, if the packed `package.json` lists a `@whystate/*` package, if installing it pulls one in, if the daemon doesn't start, if `list_sessions` doesn't reach the daemon, or if the tools listed differ from those `whystate mcp` lists from source. The CLI's build (`packages/whystate/scripts/build.ts`) bundles workspace packages into `dist/cli.js` from their sources and keeps everything in `dependencies` external, so a workspace package the CLI imports goes in `devDependencies`. It also copies the repo root's `LICENSE` and `README.md` into `packages/whystate/`, where npm packs them; the copies are gitignored, so edit the root files.
  - `pnpm --filter ngx-whystate check:packed` runs `packages/ngx-whystate/scripts/check-packed-install.ts`, which packs `ngx-whystate`'s `dist/`, installs the tarball with npm into a minimal Angular app outside the workspace that uses `withWhyState()` and `provideWhyState()`, and builds that app in development and production. It fails if the tarball has no `LICENSE` or `README.md` at its root, if the packed `package.json` lists a `@whystate/*` package or has other peer dependencies than the source's, if installing it pulls in a `@whystate/*` package, if a packed file other than a source map, `LICENSE` or `README.md` still names one, if either build fails, if the development build holds no whystate code, or if the production build holds any: the demo's `scripts/check-production-build.ts` decides that, as for the demo. The minimal app takes its Angular, NgRx and TypeScript versions from `ngx-whystate`'s `devDependencies`. The library's build (`packages/ngx-whystate/scripts/build.ts`) first builds `@whystate/protocol`, whose `dist/` types `ng build` reads, so `pnpm --filter ngx-whystate build` works on its own. Then it runs `ng build`, whose bundle leaves `@whystate/protocol` external, then has esbuild bundle the protocol into it from its sources. The types aren't bundled: a protocol type in the public API must be declared in the library, and the build fails if `dist/` still names a `@whystate/*` package. So `@whystate/protocol` is a `devDependency` there too. Last, it copies the repo root's `LICENSE` and `README.md` into `dist/`.

## Seam 3: a recorded session file in, MCP answers out

Vitest without Angular, in `packages/whystate/test/`. Example: `import.spec.ts`. Helpers: `harness.ts`; `useSeamThree(fixture)` there is how a new spec starts. This is ADR 20's contract-test seam (ADR 29).

- **Use it for a query tool's edge cases**, such as `path_history`, `find_first` and `diff` on parent and child paths, tagged values, `NaN`, destroyed instances or dropped entries, and for refusing bad imports. The log is fixed, so a test needs no polling and no store. Use seam 1 instead when the test is about recording: what a store call puts in the log, causes, sessions, reconnects, or export from a live session.
- **A fresh daemon per test: start each `describe` with `const seam = useSeamThree('shop')`.** Before each test it starts a real `whystate --port 0` and a real `whystate mcp`, both from source, and imports the named fixture with `import_session`. No app connects, so the fixture is the session tools default to; `seam.session` is its id. `useSeamThree()` with no fixture imports nothing, for tests that import a file of their own: `seam.file(name, contents)` writes one to a folder of the test's own, and `readFixture(name)` gives a fixture to write a variant of. `seam.agent.call` and `callError` work as in seam 1.
- **Run it** with `pnpm --filter whystate test`, or one file with `pnpm --filter whystate exec vitest run test/import.spec.ts`. `pnpm test` runs it.
- **The fixtures** are `packages/whystate/test/fixtures/*.whystate.json`, exports described on `Fixture` in `harness.ts`. Read a fixture's entries to know what to expect, but still take ids for `at`, `since` and `get_change` from entries the test matched, as at seam 1.
- **Regenerate them with `pnpm fixtures`** from the repo root. It runs the generator, `packages/ngx-whystate/src/fixtures/generate.ts`, under `ng test`: it drives seam 1's stores, exports each session with `export_session`, and overwrites the fixtures. It rewrites the session id, the times and the stacks, so rerunning it unchanged leaves no diff. To add a case, change the generator, not a fixture by hand.
- **A change to the export format, or to what the app records, means regenerating the fixtures and reviewing their diff** in the same change: bump the export format version in `packages/whystate/src/sessions.ts` if the format changed, rerun `pnpm fixtures`, and check that the diff holds only what you meant to change. If the format moved a field the generator rewrites, update `stabilize()` in the generator.

## Orchestrator

The orchestrator (`.sandcastle/`) is not product code, so the parent spec's seams don't cover it. Its one seam is its host-side git helpers, `updateFromMain` and `containsMain` in `.sandcastle/lib/rerun.mts`, run against real temporary git repos. Orchestrator tickets without a parent spec test there and nowhere else; its GitHub calls, agent turns and the Sandcastle sandbox are not tested.

- **`node:test`, not Vitest**, in `.sandcastle/lib/*.test.mts`. Example: `.sandcastle/lib/rerun.test.mts`. `pnpm test:orchestrator` runs them, and `pnpm test` runs that.
- **Each test builds its own repos** under a temporary directory: a bare `origin`, a clone that pushes to `main`, and a clone on the ticket's branch. The helpers take a `BranchWorktree` (the branch, its path and an `exec`), so a test passes that clone with an `exec` that records the commands instead of running `pnpm install`.
- **The host's git config is kept out**: the test points `GIT_CONFIG_GLOBAL` at a file of its own and sets `GIT_CONFIG_NOSYSTEM`.
- **Assert on the repo afterwards**, not only on the returned result: `HEAD`, the files, whether a merge is still in progress. The bugs these tests guard against left the result looking right and the branch wrong.

## Repo tooling

The scripts under `tools/lint/` are not product code either, so the parent spec's seams don't cover them, and they get no tests. Instead each one proves it can fail: a fixture under `tools/lint/fixtures/` breaks its rule, and `pnpm lint` runs the script on it and fails unless the script does. Example: `tools/lint/optional-peers-fails.ts` runs the peer lint, `optional-peers.ts`, on `fixtures/packages/` and expects exit code 1 and each problem named. `tools/lint/shell-syntax.ts` runs `bash -n` on every `scripts/*.sh`, and `shell-syntax-fails.ts` runs it on `fixtures/scripts/`; without a working `bash` on `PATH`, as on a Windows host, both say they skipped and exit 0. So a ticket that edits a script needs no manual `bash -n` criterion. A new lint script takes its input as an argument, so it can run on a fixture, and gets a fixture and a self-check step of its own. Fixtures are kept out of `eslint .`, and out of the pnpm workspace, which takes `tools/*` one level deep only. Node runs these scripts by stripping their types without checking them, so `pnpm typecheck` checks them instead: `@whystate/lint`'s `typecheck` script runs the package's own TypeScript, not the root's, on `tools/lint/tsconfig.json`, which takes every `*.ts` directly under `tools/lint/` and so leaves `fixtures/` out.

## Environment traps

Each of these cost a failed run. Their fixes are in `angular.json`, `tsconfig.spec.json`, `vitest-base.config.ts` and `src/test-setup.ts`, and for the demo app in `packages/demo`'s `tsconfig.app.json` and `angular.json`. Don't undo them.

The builder's behaviour behind them lives in `@angular/build`, under `src/builders/unit-test/`: `builder.js` and `options.js` for the target's options, and `runners/vitest/` for the Vitest runner (`build-options.js`, `configuration.js`, `executor.js`, `plugins.js`).

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Invalid or unexpected token` on `@Component()` or `@Injectable()` | Plain Vitest doesn't lower Angular decorators without the Angular compiler. | Run tests with `ng test` (the unit-test builder), never `vitest` directly. |
| `Cannot find module '@whystate/protocol'` from the Angular compiler | The builder replaces TypeScript's `customConditions` with the build target's `conditions`, and the `library` builder has none to pass on. | The `test` target's `buildTarget` is `test-build`, an `application` target that exists only to set `conditions: ["source"]`. Never build it directly. |
| `TS5096: Option 'allowImportingTsExtensions' can only be used when…` | The builder forces `noEmit: false`, and the protocol sources import `./x.ts`. | `tsconfig.spec.json` sets `rewriteRelativeImportExtensions`. |
| TestBed fails without a `document` | Angular's browser testing platform needs a DOM. | `environment: 'jsdom'`. |
| `@whystate/protocol` doesn't resolve to its source at runtime | In the `node` environment Vite uses SSR resolution and ignores the top-level `resolve.conditions`. | Moot under jsdom; `vitest-base.config.ts` sets `resolve.conditions` with `source` first. The builder keeps packages external, so Vite resolves them at runtime. |
| `The event argument must be an instance of Event` | Node's and jsdom's WebSockets both come from undici, whose events clash with jsdom's `Event`. | `src/test-setup.ts` replaces `globalThis.WebSocket` with the `ws` client. |
| Unhandled `error` crashes the test run | `ws` throws on an `error` event that has no listener. | `connection.ts` always listens for `error`; `close` handles the failure. |
| `No app has connected yet` after restarting the daemon in a test | The agent is still connected to the old daemon's port. | Use `seam.restart(options)`, which replaces the daemon and reconnects the agent together. |
| `File '…/ngx-whystate/src/…' not found in TypeScript compilation` from the Angular compiler, building the demo | The demo reads `ngx-whystate` and `@whystate/protocol` from their TypeScript sources, and the Angular compiler only accepts sources that are part of its program. | The demo's `tsconfig.app.json` `include`s the library's and the protocol's sources and sets `rootDir: ".."`. |
| `Error during dependency optimization: Could not resolve './lib/…'` from Vite, serving the demo | Vite's prebundling tries to bundle the workspace packages, whose sources import relative paths it can't resolve. | The demo's `angular.json` sets `prebundle.exclude` to `ngx-whystate` and `@whystate/protocol`. JSON can't hold a comment, so this row is its explanation. |
| `expect.poll` times out on reconnect tests | Its default 1 s timeout is shorter than the app's reconnect backoff. | `vitest-base.config.ts` sets `expect.poll.timeout` to 5 s. |

## Components and decorators

Real `@Component` classes work in seam 1 tests (spike #14). Provide the store in the component's `providers`, render it with `TestBed.createComponent`, and assert on what an agent sees, as `src/instances.spec.ts` does.

`@analogjs/vitest-angular` was the fallback. It isn't needed: the CLI's builder keeps every fix above and follows ADR 22 (Angular CLI, no Nx).

## Dependency build scripts

`pnpm-workspace.yaml` decides which dependencies may run install scripts, so installs behave the same in the sandbox and in CI. `esbuild` is allowed. `@parcel/watcher`, `lmdb` and `msgpackr-extract` are ignored: they're optional native speed-ups for the Angular CLI. A new dependency that needs its script goes in `onlyBuiltDependencies`. Playwright needs no install script; its browsers are a separate download (see seam 2).

## Before committing

Run `pnpm check`. It is exactly what CI runs: lint, typecheck, test, build.

When your diff touches a published package's (`whystate` or `ngx-whystate`) `package.json`, its `scripts/`, or a bare import in its `src/` or in `@whystate/protocol`'s `src/`, which both bundle, also run `pnpm check:packed`, or only that package's half with `pnpm --filter <package> check:packed`.

When you add, remove or change a dependency, or resolve a merge conflict in `pnpm-lock.yaml`, run `pnpm install --lockfile-only` and commit the `pnpm-lock.yaml` it writes, not a hand-edited one. CI fails when the lockfile isn't what `pnpm install --lockfile-only --fix-lockfile` writes; run that to see what it expects.
