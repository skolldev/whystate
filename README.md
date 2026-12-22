# whystate

A dev tool for Angular NgRx SignalStore. It records every state change together with its cause, and lets an agent answer the question "why is the state like this?" through an MCP server ("when and why did `cart.total` become NaN?").

An agent can see connected sessions, stores, their state now and as of any change, the event log of changes, navigations and events, with the cause of each change and how sure it is, and the route each change happened on. Session export is coming in the second slice (#82).

**whystate is 0.x.** There is no stability promise: any minor release (0.1 to 0.2, say) may break the API, the MCP tools or the export format.

## Install

Needs Angular 22+, `@ngrx/signals` 22+, `@angular/router` 22+, RxJS 7.4+ and Node 24.

1. Install the Angular library:

   ```sh
   npm install -D ngx-whystate
   ```

2. Add `withWhyState('cart')` as the last feature of each store, and `provideWhyState()` to the app config:

   ```ts
   import { provideWhyState, withWhyState } from 'ngx-whystate';

   export const CartStore = signalStore(
     withState({ items: [], total: 0 }),
     withMethods((store) => ({ /* … */ })),
     withWhyState('cart'),
   );

   export const appConfig: ApplicationConfig = {
     providers: [provideWhyState()], // or provideWhyState({ url: 'ws://127.0.0.1:5000/app' })
   };
   ```

   Both do nothing outside dev mode. If the app uses the router (`provideRouter()`), navigations are recorded too, and each change carries the route it happened on. If it uses the NgRx events plugin, every event dispatched to the global dispatcher is recorded too, and a change made by a `withReducer` or `withEventHandlers` handler has its event as its cause.

3. Add the MCP server to your agent's MCP config. It starts the daemon in the background if none is running:

   ```json
   {
     "mcpServers": {
       "whystate": {
         "command": "npx",
         "args": ["whystate", "mcp"]
       }
     }
   }
   ```

   With Claude Code: `claude mcp add whystate -- npx whystate mcp`.

   The daemon `whystate mcp` starts outlives it, so closing the agent keeps the history. It runs until you stop it or the machine restarts, even when an MCP health check such as `claude mcp list` started it. `npx whystate stop` stops it (pass the same `--port` if you changed it); its log is lost, and open apps buffer what they record and reconnect once a daemon runs again. An agent session that is still open starts a new daemon on its next query, so close the agent first to keep it stopped.

   Or run `npx whystate` to start just the daemon. Both take `--port` (default 4747) and `--max-entries <n>` (how many log entries the daemon keeps per session, default 10,000): add `"--max-entries", "50000"` to `args` to keep more of what a timer changes. `whystate mcp` passes the cap only to a daemon it starts; a daemon that is already running keeps its own, and `whystate mcp` says so on stderr. To apply a new cap, stop that daemon with `npx whystate stop` and restart the MCP server. To pin the CLI to the library's version, `npm install -D whystate` too, at the same version as `ngx-whystate`.

   **Without MCP.** Where MCP is turned off or the agent doesn't support it, the agent can run the same tools from the shell, one per command, against a daemon you started with `npx whystate`:

   ```sh
   npx whystate query --help                     # explains what the tools share, and lists them
   npx whystate query find_first --help          # one tool's description and inputs
   npx whystate query find_first --store cart --path total --equals '{"$type":"Number","value":"NaN"}'
   ```

   Inputs are flags named as the tool's inputs are. A list input repeats its flag (`--kind change --kind event`), and `--equals` takes JSON (`--equals null`, `--equals '"Rome"'`). The result is JSON on stdout. Which session answered, when there was a choice, a version mismatch, and errors go to stderr, and an error exits with 1. `whystate query` never starts a daemon, since an app has to be connected to it first.

   To tell the agent about whystate, install the skill, which covers both MCP and `whystate query`:

   ```sh
   npx skills add skolldev/whystate --skill whystate
   ```

   Or paste this into your project's `AGENTS.md` or `CLAUDE.md`:

   ```md
   ## whystate

   This app records every NgRx SignalStore state change with its cause, in dev mode. When asked why a store value changed or became wrong, ask whystate before reading code: use the whystate MCP tools, or without them run `npx whystate query --help` and then `npx whystate query <tool> --help`. Start with `summarize_entries`, use `find_first` to see when a value went wrong, and `get_entry` for that change's cause.
   ```

4. Start the app in dev mode, use it, then ask your agent what happened.

Tools so far (the same over MCP and with `whystate query`): `list_sessions`, `list_stores(includeDestroyed?)` (the live store instances, and with `includeDestroyed` the destroyed ones too), `get_state(store, path?, at?)`, `list_entries(store?, cause?, path?, confidence?, kind?, excludeStore?, since?, limit?)` (the event log: changes, store creation and destruction, navigations, NgRx events, reloads of the tab, with the total that matched; `since: 0` starts at the first entry), `summarize_entries` (the same filters, without `limit`: counts of the matching entries by kind, of changes by confidence overall and per store, and the 20 most frequent cause chains), `get_entry(id)`, `path_history(store, path, since?, limit?)` (the value at a path from the store instance's creation, then after each change that touched it, with its cause; a store name rather than an instance id follows the store's instances across reloads), `find_first(store, path, equals? or matches?, since?)` (the first change after which the value at a path equals a value, null and NaN included, or matches a regular expression, or that it already did at the start, or that a later instance was created with it), `diff(store, from, to?, path?)` (each path of a store that changed between two entries, or an entry and now, with its value before and after, also across a reload), `export_session(path)` and `import_session(path)`. None changes the app. Every tool but `list_sessions` and `import_session` takes `session`; without it, a tool answers from the tab you last focused (falling back to the most recently active one), and when several tabs are open it says which session answered. `export_session` saves a session to a JSON file, which `import_session` loads again as a read-only imported session that every log tool answers on; the `whystate mcp` or `whystate query` process reads and writes the file, relative to its working directory, and never overwrites one. Without an agent, `npx whystate import <file>` loads an export into the running daemon the same way and prints the new session's id.

## Upgrading

Installing a new version doesn't replace the processes that are already running: the daemon runs until it is stopped, and the MCP server until the agent session ends. After upgrading `ngx-whystate` and `whystate`, which should be at the same version:

1. End the agent session. An agent can't restart its own MCP server, and one still open starts a daemon again on its next query.
2. Stop the daemon with `npx whystate stop`. Its log is lost, so `export_session` first what you want to keep. A daemon from before 0.1.2 can't be stopped this way: the command names its process id, to end it yourself.
3. Restart the dev server, reload the app, and start the agent session again. It starts a daemon of the new version.

If a step was missed, whystate says so. A daemon too old or too new to understand the app refuses it, and the app warns in the browser console. The MCP server and `whystate query` refuse such a daemon with an error. When only the package versions differ, everything still works, but the app warns in the console, and tool answers name the versions that are running.

## When the cause is unknown

whystate knows a change's cause when the change happens during a call to a store method through the store instance (from a component, a service or another store), or while an NgRx event is delivered. A change made later by a method's async work, after an `await`, say, is put down to the store's method calls still in flight, as `likely` or `ambiguous`. So is an NgRx event dispatched from such work, an `rxMethod` callback say, along with the changes its reducers and handlers make, with the calls in flight on any store as candidates (`likely`, `contracts.commitPlan > [Contracts] planCommitted`). Otherwise the cause is `unknown`, and the first such change of each store made by a `patchState` logs a warning. The usual reasons:

- **A method defined after `withWhyState()`.** whystate sees only the methods defined before it: put it last in the store.
- **The store's own hooks.** An `onInit` hook in a feature before `withWhyState()`, which is every hook once `withWhyState()` is last, calls the store's methods directly, not through the instance, so whystate doesn't see the calls. What the hook writes at once is part of the store's state at creation; what it starts, such as a load or a timer, comes out `unknown`. NgRx's examples often load data this way.
- **An `effect`, a timer or a DOM listener** that writes to the store, or calls its methods, from inside the store, such as one set up in `onInit`.
- **A `signalMethod` or `rxMethod` bound to a signal.** Called with a plain value, it is tracked like any other method. Bound to a signal, it runs later, from an effect, each time the signal changes. An `rxMethod` bound to an observable runs each time the observable emits.
- **Async work after a delay or debounce**, such as a `withEventHandlers` handler that writes after `delay()`. An `rxMethod` call stays the cause while the work it started is open, so work started after `debounceTime` or queued by `concatMap` comes out `unknown`, as does all of it if the app and `ngx-whystate` resolve different copies of rxjs ([ADR 28](docs/adr/0028-rxmethod-tracking.md)).
- **State that changes without a `patchState`**, such as `withLinkedState` following another store's state. The change is recorded on its own when effects next run. Its cause has a `reason` that says so, and it has no stack trace.

To get a cause, start the work from outside the store: call the store's method from the component or service that needs it, rather than from `onInit`, and set up timers and listeners in a service that calls the store's methods.

```ts
// The store loads itself: the load's changes are unknown.
withHooks({ onInit: (store) => store.load() }),

// The page that needs the data loads it: the changes have `load` as their cause.
export class FleetPage {
  readonly fleet = inject(FleetStore);
  constructor() {
    this.fleet.load();
  }
}
```

Where the work can't move out of the store, or has no method to call, such as a `signalMethod` bound to a signal, a timer or a DOM listener, name it with `causedBy(label, fn)`. It runs `fn` and returns its result; every change made synchronously while it runs, and every NgRx event dispatched, has the label in its chain, as `exact` unless it runs in a store method's async work (below):

```ts
import { causedBy } from 'ngx-whystate';

// A method called inside it: the chain is `telemetry sampler > fleet.applyTelemetry`.
interval(250).subscribe(() => causedBy('telemetry sampler', () => fleet.applyTelemetry(sample())));

// A signalMethod bound to a signal, from inside the store: the chain is `track position`.
track: signalMethod<Position>((position) => causedBy('track position', () => patchState(store, { position }))),
```

It nests like a method call: inside a method, it comes after the method (`fleet.load > cache refill`). `list_entries`' `cause` filter finds the changes it labels by the label's exact text. Called outside any method or event, such as in an `rxMethod` callback or after an `await`, it keeps what whystate would have said just before it ran, and adds the label:

- a `patchState` made directly inside it is put down to that store's method calls in flight, as `likely` or `ambiguous`, with the label after them (`fleet.refuel > Api`), and is `exact` with the label alone (`Api`) when that store has none;
- an event dispatched directly inside it is put down to the calls in flight on any store, likewise (`fleet.refuel > Api > [Fleet] refueled`);
- a store method called inside it is `exact`, `Api > fleet.applyTelemetry`, whatever else is in flight, as it is without the label.

So a label on a timer or a listener also comes out `likely` when it writes to a store, or dispatches an event, while an unrelated call is in flight. To keep it `exact`, call a store method inside it.

It covers synchronous work only: a promise `fn` returns isn't tracked, so a change made after an `await` inside `fn` doesn't carry the label. An async store method called inside it is tracked as usual, with the label in its chain: its later changes are `likely`, `telemetry sampler > fleet.load`. Outside dev mode it only calls `fn`: that stub is the one piece of ngx-whystate a production build keeps, so ngx-whystate is listed in the build's third-party licenses.

## What the event log holds

Each session's event log holds:

- **store state**: every store instance's state, as it was after each change, and the name of the component that provides it, for a store scoped to a component;
- **method arguments**: the arguments of every store method call that caused a change;
- **event payloads**: the payload of every NgRx event dispatched to the global dispatcher;
- **routes**: the page URL when the app connected and after each reload, the URL of every navigation, with its query string, and the route each change happened on;
- **stack traces**: the app's frames of the call stack taken when each change happened, without whystate's and its dependencies'.

It is kept only in the daemon's memory, on the developer's machine: the daemon listens on 127.0.0.1, keeps 10,000 entries per session (`--max-entries <n>` on `npx whystate` or `npx whystate mcp` changes that; see install step 3), and loses them all when it stops. Over the cap it takes the store or event type with the most entries (navigations and reloads count as one) and drops the oldest change of that store's most frequent cause chain. So a store that changes on a timer drops only its own history, the timer's changes before the user's, and a quiet store's survives. A `causedBy` label that differs on every call, such as one with an id in it, makes each change a chain of its own, which then can't be told from a user's. Nothing is sent anywhere else. Your agent sees whatever its tools return.

To keep a path of a store's state out of the log, list it in `exclude`:

```ts
withWhyState('account', { exclude: ['token', 'cards[*].number'] }),
```

Paths are written as in `get_state` (`cache`, `items[0].blob`); `*` matches any key or index. A key that contains a dot or a bracket is quoted, as in `users["ada@example.com"].phone`, and `["*"]` is the key `*` itself. The event log, and the agent, see `{ $type: 'Excluded' }` there instead. `exclude` covers store state only: method arguments and event payloads are recorded in full. A change that touches only excluded paths isn't recorded at all, so the method call that made it appears in the log only if it also makes a change that is recorded.

Exclude sensitive data, such as tokens, passwords or personal details, before you share a session. Once export arrives (#82), an exported session holds everything above, and is meant to be attached to bug reports.

## Demo

`packages/demo` is a small fruit shop that shows every kind of cause: a search `rxMethod` and an async `loadFeatured` (`exact`, then `likely`, or `ambiguous` with both in flight), a cart driven by the NgRx events plugin (each reducer change has its event as its `exact` cause), and a `checkout` method that calls into the catalog and dispatches an event (nested chains such as `cart.checkout > catalog.recordSale` and `cart.checkout > [Cart] cleared`), and an Escape key listener that empties the cart, named with `causedBy` (`Escape key > [Cart] cleared`).

1. Start the daemon: `pnpm --filter whystate exec node --conditions=source src/cli.ts`. It listens on port 4747.
2. Start the demo app in dev mode: `pnpm --filter @whystate/demo start`, and open http://localhost:4200/. It connects to the daemon on 4747; to use one on another port, open it with the daemon's address, e.g. `http://localhost:4200/?daemon=ws://127.0.0.1:5000/app`.
3. Connect an agent: add an MCP server that runs the CLI with `mcp`, from the repo root:

   ```json
   {
     "mcpServers": {
       "whystate": {
         "command": "node",
         "args": ["--conditions=source", "packages/whystate/src/cli.ts", "mcp"]
       }
     }
   }
   ```

   (With Claude Code: `claude mcp add whystate -- node --conditions=source packages/whystate/src/cli.ts mcp`.) It starts the daemon itself if step 1 was skipped. Click around the shop, then ask the agent why `cart.total` went back to 0.

`pnpm --filter @whystate/demo test` runs the Playwright smoke test: it starts its own daemon and dev server on random ports, clicks through the shop and checks what an agent sees. It needs Chromium: `pnpm --filter @whystate/demo exec playwright install chromium`. `pnpm --filter @whystate/demo build` makes a production build and fails if it holds any whystate code.

## Develop

pnpm workspace, Node 24:

- `packages/protocol`: `@whystate/protocol`, the versioned messages between app and daemon.
- `packages/ngx-whystate`: the Angular library (built with the Angular CLI). Holds the seam 1 tests.
- `packages/whystate`: the CLI, daemon, MCP server and `whystate query`; the tools both serve are in `src/tools.ts`.
- `packages/demo`: the demo app and the Playwright smoke test.
- `tools/lint`: the ESLint config, and the repo's own lint scripts with the fixtures that prove they can fail.

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. Tests run the CLI from source (`node --conditions=source`), so they need no build.

- Packages: `ngx-whystate` (the Angular library: `withWhyState('cart')`, `provideWhyState()`) and `whystate` (CLI: `npx whystate`, `npx whystate mcp`, `npx whystate query <tool>`, `npx whystate import <file>`).
- Terms: [GLOSSARY.md](GLOSSARY.md)
- Decisions: [docs/adr/](docs/adr/)
- First slice: [ADR 23](docs/adr/0023-first-slice.md)
- License: [MIT](LICENSE)
