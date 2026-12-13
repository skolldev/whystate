# whystate

A dev tool for Angular NgRx SignalStore. It records every state change together with its cause, and answers the question "why is the state like this?" in two ways:

- **MCP server**: agents can look at state and investigate changes ("when and why did `cart.total` become NaN?").
- **Sidecar**: a separate browser tab that shows every state and every change, and replays history, animated, without touching the app.

Status: first slice done; the npm release (#81) and the second slice (#82) are next. An agent can see connected sessions, stores, their state now and as of any change, the history of changes with the cause of each and how sure it is, and the route each change happened on.

## Use

1. Add `withWhyState('cart')` as the last feature of each store, and `provideWhyState()` to the app config:

   ```ts
   export const CartStore = signalStore(
     withState({ items: [], total: 0 }),
     withMethods((store) => ({ /* … */ })),
     withWhyState('cart'),
   );

   export const appConfig: ApplicationConfig = {
     providers: [provideWhyState()], // or provideWhyState({ url: 'ws://127.0.0.1:5000/app' })
   };
   ```

   Both do nothing outside dev mode. If the app uses the router (`provideRouter()`), navigations are recorded too, and each change carries the route it happened on. If it uses the NgRx events plugin, every event dispatched to the global dispatcher is recorded too, and a change made by a `withReducer` handler has its event as its cause.
2. Add `npx whystate mcp` to your agent's MCP config. It starts the daemon in the background if none is running.
   Or run `npx whystate` to start just the daemon. Both take `--port` (default 4747).

MCP tools so far: `list_sessions`, `list_stores`, `get_state(store, path?, at?)`, `list_changes(store?, path?, since?, limit?)` (the event log: changes, store creation and destruction, navigations, NgRx events) and `get_change(id)`. All are read-only.

## Demo

`packages/demo` is a small fruit shop that shows every kind of cause: a search `rxMethod` and an async `loadFeatured` (`exact`, then `likely`, or `ambiguous` with both in flight), a cart driven by the NgRx events plugin (each reducer change has its event as its `exact` cause), and a `checkout` method that calls into the catalog and dispatches an event (nested chains such as `checkout > recordSale` and `checkout > [Cart] cleared`).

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
- `packages/whystate`: the CLI, daemon and MCP server.
- `packages/demo`: the demo app and the Playwright smoke test.
- `tools/lint`: the ESLint config, and the repo's own lint scripts with the fixtures that prove they can fail.

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. Tests run the CLI from source (`node --conditions=source`), so they need no build.

- Packages: `ngx-whystate` (the Angular library: `withWhyState('cart')`, `provideWhyState()`) and `whystate` (CLI: `npx whystate`, `npx whystate mcp`).
- Terms: [GLOSSARY.md](GLOSSARY.md)
- Decisions: [docs/adr/](docs/adr/)
- First slice: [ADR 23](docs/adr/0023-first-slice.md)
