# Glossary

Project name: **whystate**. The Angular library is `ngx-whystate`; the CLI is `whystate`.

- **Store**: an NgRx SignalStore definition (`signalStore(...)`).
- **Store instance**: one live instance of a store. Root-provided stores have one; component-provided stores can have many.
- **WhyState feature**: the store feature (`withWhyState()`) that captures state changes from a store instance.
- **Change**: one recorded state update: the state patch, timestamp, store instance, and its cause (if known).
- **Cause**: what triggered a change: store method name and arguments, call stack, and (later) a causal chain across async work.
- **Entry**: one item in the event log, with an id: a change, a store instance being created or destroyed, or a navigation. _Avoid_: change, for an entry that isn't a state update.
- **Event log**: the ordered list of entries plus periodic full snapshots, held by the daemon. Its entries share one sequence of ids.
- **Navigation**: an event log entry recording that the app's router moved to a new URL. Each change carries the **route** (URL) of the latest navigation before it.
- **Daemon**: the local Node process (`npx <tool>`) that receives events from apps over WebSocket and serves the MCP server and the sidecar.
- **Session**: one connected app instance (one browser tab). The daemon keeps sessions apart.
- **Sidecar**: the separate UI for browsing and replaying the event log. Replay happens only in the sidecar, never in the app.
- **MCP server**: exposes the event log and current state to agents as tools.
