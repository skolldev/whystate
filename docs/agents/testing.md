# Testing

Read this before writing or changing a test. The seams themselves are defined in the parent spec's Testing Decisions (#1). They are pre-agreed: test only at them.

## Seam 1: store method calls in, MCP answers out

Vitest with Angular TestBed, in `packages/ngx-whystate`. Example: `src/whystate.spec.ts`. Helpers: `src/testing/harness.ts`.

- **A fresh daemon per test.** `beforeEach` calls `startDaemon()`, which runs a real `whystate --port 0` process on a random free port, and `connectAgent(daemon.port)`, which connects a real MCP client to a real `whystate mcp` process. Then `provideWhyState({ url: daemon.url })` goes into `TestBed.configureTestingModule`. `afterEach` resets TestBed and stops the agent and the daemon. Each test starts with an empty log.
- **The CLI runs from source.** The harness runs `node --conditions=source packages/whystate/src/cli.ts`, so workspace packages resolve to their TypeScript sources and no build is needed.
- **Use `expect.poll` for anything an agent sees.** Changes reach the daemon asynchronously, so assert with `await expect.poll(() => agent.call('list_stores')).toMatchObject(...)`.
- **Assert on what an agent sees**: MCP tool results, never internals.

## Seam 2: the Playwright smoke test

One test that drives the demo app in a real browser with the daemon running (#11). Not built yet.

## Environment traps

Each of these cost a failed run. Their fixes are in `vitest.config.ts` and `src/test-setup.ts`. Don't undo them.

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Invalid or unexpected token` on `@Injectable()` | Vitest's transform doesn't lower Angular decorators without the Angular compiler. | No decorators in library code yet: `WhyStateConnection` is provided with a factory. For components see the open question below. |
| TestBed fails without a `document` | Angular's browser testing platform needs a DOM. | `environment: 'jsdom'`. |
| `@whystate/protocol` doesn't resolve to its source | In the `node` environment Vite uses SSR resolution and ignores the top-level `resolve.conditions`. | Moot under jsdom; `vitest.config.ts` sets `resolve.conditions` with `source` first. |
| `The event argument must be an instance of Event` | Node's and jsdom's WebSockets both come from undici, whose events clash with jsdom's `Event`. | `src/test-setup.ts` replaces `globalThis.WebSocket` with the `ws` client. |
| Unhandled `error` crashes the test run | `ws` throws on an `error` event that has no listener. | `connection.ts` always listens for `error`; `close` handles the failure. |
| `expect.poll` times out on reconnect tests | Its default 1 s timeout is shorter than the app's reconnect backoff. | `vitest.config.ts` sets `expect.poll.timeout` to 5 s. |

## Open question: components and decorators

Tests that need a real `@Component` (story 15, #6) hit the decorator trap above. Spike #14 picks the toolchain: Angular's `@angular/build:unit-test` builder first, `@analogjs/vitest-angular` as the fallback. Until it lands, don't write tests with decorated classes.

## Dependency build scripts

`pnpm-workspace.yaml` decides which dependencies may run install scripts, so installs behave the same in the sandbox and in CI. `esbuild` is allowed. `@parcel/watcher`, `lmdb` and `msgpackr-extract` are ignored: they're optional native speed-ups for the Angular CLI. A new dependency that needs its script goes in `onlyBuiltDependencies`. Playwright needs no install script; its browsers are a separate download (#11).

## Before committing

Run `pnpm check`. It is exactly what CI runs: lint, typecheck, test, build.
