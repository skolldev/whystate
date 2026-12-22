# Testing

Read this before writing or changing a test. The seams are defined in the parent specs' Testing Decisions: #1 for seams 1 and 2, #82 for seam 3. They are pre-agreed: test only at them, and at the orchestrator's and repo tooling's own seams below. This file is the one list of seams; other docs point here.

## Seam 1: store method calls in, MCP answers out

Vitest with Angular TestBed, in `packages/ngx-whystate`. Examples: `src/whystate.spec.ts`, and `src/instances.spec.ts` for stores a `@Component` provides. Helpers: `src/testing/harness.ts`; `useSeamOne()` there is how a new spec starts.

- **Tests run through Angular's `@angular/build:unit-test` builder** (`ng test`), with Vitest as its runner, so decorators and templates are AOT-compiled. `pnpm test` calls it. Don't run `vitest` directly: it skips the Angular compiler, and `vitest.config.ts` is a stub that throws to say so.
- **Run one spec file, or one test,** from the repo root (`--include` is relative to the package, `--filter` is a regex on suite and test names):

  ```sh
  pnpm --filter ngx-whystate exec ng test --watch=false --include src/changes.spec.ts
  pnpm --filter ngx-whystate exec ng test --watch=false --include src/changes.spec.ts --filter 'keeps only the newest'
  ```
- **The builder owns test discovery and TestBed setup.** `vitest-base.config.ts` only adds the environment, resolve conditions, isolation and timeouts. It turns isolation back on, so module state can't leak between spec files. `src/test-setup.ts` only swaps in `ws` and clears session storage before each test, so each test starts as a new browser tab, whose instance ids start at `#1`.
- **Start each spec file's `describe` with `const seam = useSeamOne()`.** Before each test it starts a real daemon (`whystate --port 0`) and a real `whystate mcp` client, and provides `provideWhyState({ url })` to TestBed. After each test it tears them down, so each test starts with an empty log. Tests reach them as `seam.daemon` and `seam.agent`. Also in the harness: `connectAgent(port, { cwd, args })` starts `whystate mcp` in another working directory, against which `export_session` and `import_session` resolve paths, or with more flags such as `--max-entries`, and its `agent.stderr()` returns what that process wrote to stderr; `runCli(args, { cwd })` runs a one-shot command such as `import <file>`; `useSeamOne({ provide: false })` leaves TestBed to you; `seam.restart({ maxEntries })` restarts the daemon with other options; `seam.reconnectAgent()` restarts the MCP server; `seam.daemon.exited` resolves with the daemon process's exit code once it exits, as after `runCli(['stop', …])`. Examples: `src/export.spec.ts`, `src/stop.spec.ts`.
- **The CLI runs from source** (`node --conditions=source packages/whystate/src/cli.ts`), so no build is needed.
- **Outages are real too.** `startDaemon({ port })` starts a daemon on a port an app is already trying; `linkTo(port)` puts a TCP link between app and daemon that `cut()` drops, and whose `failedConnects()` counts the app's connections that closed before the daemon answered, including those tried while the link is cut: poll it to let an app fail to connect, never sleep. Example: `src/offline.spec.ts`.
- **Use `expect.poll` for anything an agent sees.** Changes reach the daemon asynchronously.
- **A daemon that speaks another protocol version is the one stand-in**: `daemonSpeaking` in `src/versions.spec.ts` sends the refusal text of released daemons, as a literal, since no real daemon here can speak another version. Don't stand in for a daemon otherwise.
- **Assert on what an agent sees**: MCP tool results, never internals. The daemon and the MCP server are separate processes, so the test process's globals tell you nothing about them.
- **The daemon's checks on malformed app messages are not tested at seam 1**; they are reviewed by reading, under the branch rule in `CODING_STANDARDS.md`. Don't build a way to send raw app messages.
- **Match `list_entries` entries on `kind` as well as `id`, and take any `at`, `from`, `to`, `since` or `get_entry` id from an entry you matched**, never a literal: a new kind of entry shifts every id after it. `seam.agent.entries(expected, args?, poll?)` polls until it matches and returns the entries (`poll` overrides `expect.poll`'s options, such as its `timeout`); `ids()` compares a filtered result with them. Example: `src/changes.spec.ts`. `pnpm lint` fails on a literal id in a `.call(...)` or `.callError(...)` argument, other than `since: 0`, the start of the log; a test that truly needs an id no entry has computes it (`oldest.id - 1`) or disables the rule on that line, with the reason after `--`.
- **To simulate a reload, reset TestBed and open the app again.** Session storage survives, as in a real tab, and the new app is a new page load. Expect, as with a real reload, a `reload` entry, then a `destroyed` entry for each instance that was still live, and the new instances numbered after the old ones (`cart#1` before, `cart#2` after). Examples: `src/reloads.spec.ts`, `src/sessions.spec.ts`.

## Seam 2: the Playwright smoke test

One Playwright test, `packages/demo/e2e/smoke.spec.ts`, drives the demo app in a real browser with the daemon running, and asserts through a real MCP client that the changes are there with their causes and confidence levels. It proves the real WebSocket connection and the dev-mode wiring; everything else is seam 1's job.

- **Its fixtures start everything** (`e2e/fixtures.ts`): the demo app, a daemon and a `whystate mcp`, each on a random free port. Playwright's `webServer` isn't used: it needs a fixed port.
- **Run it** with `pnpm --filter @whystate/demo test`. It needs Chromium at the version the exact `@playwright/test` pin expects. In the sandbox, `sandboxProvider()` in `.sandcastle/lib/sandbox.mts` mounts the host's Playwright cache (`~/.cache/ms-playwright`, or `~/Library/Caches/ms-playwright` on macOS) read-only and points `PLAYWRIGHT_BROWSERS_PATH` at it, so host tooling installs browsers there and nowhere else. Bump the pin only together with the host's browsers: re-run the wizard's (`scripts/setup-wsl-host.sh`) Playwright stage, or on macOS `playwright install chromium`.
- **Take the page fixture last** in the test's arguments, so the page closes before the daemon stops.
- **`sourceOf` (`e2e/frames.ts`) maps a stack frame to its source file** with the source map the dev server serves, whose app sources are relative to the app's root. It reads the script and the map with Node's `fetch`, not Playwright's `page.request`: the dev server inlines the map as a `data:` URL, which `page.request` can't read.

## Build checks that aren't tests

- **The production build check**: `pnpm --filter @whystate/demo build` runs `scripts/check-production-build.ts`, which fails if the bundle holds whystate code or a `WebSocket`.
- **The packed-install check**: `pnpm check:packed`, or one package's half with `pnpm --filter <package> check:packed`. Each half packs a published package, installs the tarball outside the workspace and checks it works there; [ADR 36](../adr/0036-build-and-check-details.md) says what it checks. It needs network, so it isn't part of `pnpm check`: CI runs it after. The `ngx-whystate` half also needs the Chromium seam 2 uses: it serves the app and checks that a change's stack holds only the app's frames.
  - Each half rebuilds its package first, so a "prove it fails" step changes the script or the build. Deleting a build output doesn't work: the rebuild puts it back.
  - Both builds (`packages/<package>/scripts/build.ts`) bundle `@whystate/protocol` from its sources, so a workspace package a published package imports goes in `devDependencies`. Types aren't bundled: a protocol type in `ngx-whystate`'s public API is declared in the library.
  - It runs on Windows too. Both halves start commands with `tools/lint/commands.ts`, never `node:child_process` directly: on Windows `pnpm`, `npm` and `node_modules/.bin` commands are `.cmd` shims, which it runs through `cmd.exe` with escaped arguments, never `shell: true`.
  - Both builds copy the repo root's `LICENSE` and `README.md` into the package. The copies are gitignored: edit the root files.
- **`release.yml` calls `ci.yml`**, so a step added to `ci.yml` also runs before every release.

## Seam 3: a recorded session file in, MCP answers out

Vitest without Angular, in `packages/whystate/test/`. Example: `import.spec.ts`. The agent here also runs `whystate query`, the same tools from the shell: `seam.query(['get_state', '--store', 'cart'])` runs it against the test's daemon, and `runCli(args)` runs any one-shot command. Test `query` only for what it adds, how flags become inputs and where output and errors go (`query.spec.ts`); a tool's answers are tested once, over MCP. Helpers: `harness.ts`; `useSeamThree(fixture)` there is how a new spec starts. This is ADR 20's contract-test seam (ADR 29).

- **Use it for a query tool's edge cases**, such as `path_history`, `find_first` and `diff` on parent and child paths, tagged values, `NaN`, destroyed instances or dropped entries, and for refusing bad imports. The log is fixed, so a test needs no polling and no store. `whystateAtVersion(version)` is the CLI from source under another package version, to run an older daemon or front end (`versions.spec.ts`). Use seam 1 when the test is about recording: what a store call puts in the log, causes, sessions, reconnects, or export from a live session.
- **Start each `describe` with `const seam = useSeamThree('shop')`.** Before each test it starts a real daemon and `whystate mcp` from source and imports the named fixture; `seam.session` is its id. `useSeamThree()` imports nothing, for tests that import a file of their own (`seam.file(name, contents)`, `readFixture(name)`).
- **Take entries from the harness**, not from your own `list_entries` call and `Entry` interface: `seam.entries(filter?)`, `seam.changes(store, path?)`, the `Entry` type and `ids()` are exported from `harness.ts`.
- **Run it** with `pnpm --filter whystate test`, or one file with `pnpm --filter whystate exec vitest run test/import.spec.ts`. `pnpm test` runs it.
- **The fixtures** are `packages/whystate/test/fixtures/*.whystate.json`. Read one to know what to expect, but still take ids from entries the test matched.
- **What agents are told has a size cap** (ADR 30). `tools.spec.ts` reads `tools/list` and the server's `instructions` through the MCP client, fails over a cap and prints each tool's size. Shorten the text: a cap is raised only when the ticket names the new number.
- **Regenerate them with `pnpm fixtures`**, never by hand: change the generator (`packages/ngx-whystate/src/fixtures/generate.ts`) to add a case. Rerunning it unchanged leaves no diff.
- **A change to the export format, or to what the app records, regenerates the fixtures in the same change**: bump the export format version in `packages/whystate/src/sessions.ts` if the format changed, rerun `pnpm fixtures`, and check the diff holds only what you meant. If the format moved a field the generator rewrites, update `stabilize()` in the generator.

## Orchestrator

The orchestrator (`.sandcastle/`) is not product code. Tickets for it test only at these two seams, with `node:test` in `.sandcastle/lib/*.test.mts` (`pnpm test:orchestrator`, which `pnpm test` runs). Its GitHub calls and agent turns are not tested.

1. **Its host-side git helpers** in `.sandcastle/lib/rerun.mts`, against real temporary git repos. Example: `rerun.test.mts`. Keep the host's git config out (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`), and assert on the repo afterwards (`HEAD`, the files, whether a merge is in progress), not only on the returned result.
2. **`sandboxProvider()`'s secret handling** in `.sandcastle/lib/sandbox.mts`, against the real sandbox in `sandbox.test.mts`: bwrap on Linux, Seatbelt on macOS. Nested bwrap works inside the agents' sandbox, so on Linux it runs there and in CI. macOS refuses to nest Seatbelt, so on a Mac it runs on the host and skips inside an agent's sandbox; it also skips where neither can run, such as the Windows host. A leak check searches for a marker that survives shell quoting, not only the exact value, and its failure messages never print the value.

## Repo tooling

The scripts under `tools/lint/` get no tests. Instead each `<name>.ts` has a `<name>-fails.ts` that runs it on a fixture under `tools/lint/fixtures/` and fails unless the script fails, and `pnpm lint` runs both. A new lint script takes its input as an argument and gets its own fixture and `-fails` script. An ESLint rule of our own, such as `no-comments.ts`, gets a `-fails` script too. Fixtures are kept out of `eslint .` and the pnpm workspace. `pnpm typecheck` typechecks the scripts, since Node runs them without checking types.

## Environment traps

Each of these cost a failed run. Their fixes are in `angular.json`, `tsconfig.spec.json`, `vitest-base.config.ts` and `src/test-setup.ts`, and for the demo app in `packages/demo`'s `tsconfig.app.json` and `angular.json`. Don't undo them.

The builder's behaviour behind them lives in `@angular/build`, under `src/builders/unit-test/`.

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Invalid or unexpected token` on `@Component()` or `@Injectable()` | Plain Vitest doesn't lower Angular decorators without the Angular compiler. | Run tests with `ng test`, never `vitest` directly. |
| `Cannot find module '@whystate/protocol'` from the Angular compiler | The builder replaces TypeScript's `customConditions` with the build target's `conditions`, and the `library` builder has none to pass on. | The `test` target's `buildTarget` is `test-build`, an `application` target that exists only to set `conditions: ["source"]`. Never build it directly. |
| `TS5096: Option 'allowImportingTsExtensions' can only be used when…` | The builder forces `noEmit: false`, and the protocol sources import `./x.ts`. | `tsconfig.spec.json` sets `rewriteRelativeImportExtensions`. |
| TestBed fails without a `document` | Angular's browser testing platform needs a DOM. | `environment: 'jsdom'`. |
| `@whystate/protocol` doesn't resolve to its source at runtime | In the `node` environment Vite uses SSR resolution and ignores the top-level `resolve.conditions`. | `vitest-base.config.ts` sets `resolve.conditions` with `source` first. |
| `The event argument must be an instance of Event` | Node's and jsdom's WebSockets both come from undici, whose events clash with jsdom's `Event`. | `src/test-setup.ts` replaces `globalThis.WebSocket` with the `ws` client. |
| A tab claims focus it shouldn't, or a `window` or `document` event reaches every tab | jsdom's `document.hasFocus()` always returns `true`, and seam 1's "tabs" are injectors in one jsdom, so they share one `window` and one `document`. | Stub `vi.spyOn(document, 'hasFocus').mockReturnValue(false)`, and dispatch a `window` event while only the tab under test exists, as `src/default-session.spec.ts` does. |
| Unhandled `error` crashes the test run | `ws` throws on an `error` event that has no listener. | `connection.ts` always listens for `error`; `close` handles the failure. |
| `No app has connected yet` after restarting the daemon in a test | The agent is still connected to the old daemon's port. | Use `seam.restart(options)`, which replaces the daemon and reconnects the agent together. |
| `File '…/ngx-whystate/src/…' not found in TypeScript compilation`, building the demo | The demo reads `ngx-whystate` and `@whystate/protocol` from their sources, and the Angular compiler only accepts sources in its program. | The demo's `tsconfig.app.json` `include`s them and sets `rootDir: ".."`. |
| `Error during dependency optimization: Could not resolve './lib/…'` from Vite, serving the demo | Vite's prebundling tries to bundle the workspace packages. | The demo's `angular.json` sets `prebundle.exclude` to `ngx-whystate` and `@whystate/protocol`. JSON can't hold a comment, so this row is its explanation. |
| The smoke test's stack assertion fails in CI only, with `captureStack` in the stack and every frame in `main.js` | The Angular CLI turns its cache off when `CI` is set, and Vite's prebundling with it, so NgRx and Angular land in the app's bundle next to whystate, where trimming can't tell them apart. A developer's dev server prebundles them. | The demo's `angular.json` sets `cli.cache.environment` to `all`. Reproduce CI locally with `CI=true pnpm --filter @whystate/demo test`. |
| `expect.poll` times out on reconnect tests | Its default 1 s timeout is shorter than the app's reconnect backoff, which doubles up to 10 s. Under load the daemon can come up just after an attempt, so the next one is up to 10 s away. | `vitest-base.config.ts` sets `expect.poll.timeout` to 5 s. A wait on a reconnect after an outage passes the harness's `reconnect` timeout, twice the backoff's maximum (`agent.entries(expected, args, reconnect)` or `expect.poll(fn, reconnect)`), as `src/offline.spec.ts` does. |

## Components and decorators

Real `@Component` classes work in seam 1 tests. Provide the store in the component's `providers`, render it with `TestBed.createComponent`, and assert on what an agent sees, as `src/instances.spec.ts` does.

## Dependency build scripts

`pnpm-workspace.yaml` decides which dependencies may run install scripts, so installs behave the same in the sandbox and in CI. A new dependency that needs its script goes in `onlyBuiltDependencies`.

## Before committing

Run `pnpm check`: lint, typecheck, test, build. CI runs it, and also two checks that need network: `pnpm check:packed` and a lockfile check.

When your diff touches a published package's (`whystate` or `ngx-whystate`) `package.json`, its `scripts/`, or a bare import in its `src/` or in `@whystate/protocol`'s `src/`, or when it touches `captureStack` or `INTERNAL_FRAMES` in `with-whystate.ts`, or `packages/demo/scripts/check-trimmed-stack.ts` or the `packages/demo/e2e/processes.ts` and `frames.ts` it shares with the smoke test, also run `pnpm check:packed`.

When you add, remove or change a dependency, or resolve a merge conflict in `pnpm-lock.yaml`, run `pnpm install --lockfile-only` and commit the `pnpm-lock.yaml` it writes, never a hand-edited one. CI fails when the lockfile isn't what `pnpm install --lockfile-only --fix-lockfile` writes.
