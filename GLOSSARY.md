# Glossary

Project name: **whystate**. The Angular library is `ngx-whystate`; the CLI is `whystate`.

- **Store**: an NgRx SignalStore definition (`signalStore(...)`).
- **Store instance**: one live instance of a store. Root-provided stores have one; component-provided stores can have many.
- **WhyState feature**: the store feature (`withWhyState()`) that captures state changes from a store instance.
- **Change**: one recorded state update: the state patch, timestamp, store instance, and its cause (if known).
- **Cause**: what triggered a change: the chain of store method calls, dispatched **events** and `causedBy` labels that led to it (across stores, e.g. `checkout > [Order] placed`, or `telemetry sampler > applyTelemetry` for work the app labelled with `causedBy`), their arguments and payloads, the call stack, and a confidence.
- **Confidence**: how sure a cause is (ADR 16). `exact`: made synchronously inside a store method, by a `withReducer` handler while its event was dispatched, by a `withEventHandlers` handler while its event was delivered, with that event in the chain, or synchronously inside `causedBy(label, fn)`, with the label in the chain. `likely`: made outside any method while exactly one async method of that store instance was in flight. `ambiguous`: several were in flight, all listed as **candidates**. `unknown`: none, or the state changed without a `patchState`, such as `withLinkedState` following another store's state; such a change is recorded on its own when effects next run.
- **In flight**: an async method call still running: one that returned a promise, until it settles, or an `rxMethod` call with a plain value, until the work it started completes, errors or is cancelled. Tracked per store instance.
- **Event**: an NgRx events-plugin event dispatched to the app's global dispatcher, recorded as an entry with its type (`[Cart] itemAdded`) and payload. Not to be confused with the event log, which holds every kind of entry.
- **Entry**: one item in the event log, with an id: a change, a store instance being created or destroyed, a navigation, an event, or a reload of the tab (followed by the destruction of the instances that died with the old page). _Avoid_: change, for an entry that isn't a state update.
- **Event log**: the ordered list of entries plus periodic full snapshots, held by the daemon. Its entries share one sequence of ids, with gaps where its cap dropped entries: each store's or event type's oldest first, from the one with the most.
- **Navigation**: an event log entry recording that the app's router moved to a new URL. Each change carries the **route** (URL) of the latest navigation before it.
- **Daemon**: the local Node process (`npx <tool>`) that receives events from apps over WebSocket and serves the MCP server. It will also serve the sidecar.
- **Session**: one app instance's event log, kept apart from the others by the daemon. A **live session** is one connected app instance (one browser tab), or one that can still reconnect. An **imported session** was loaded from an export: it is read-only and no app ever connects to it. The **default session**, which a query that names no session answers from, is the live session whose tab the person focused most recently; if none has had focus, the most recently active one; with no live session, the most recently imported one. When the default was picked from several live sessions, the answer says which one it was.
- **Export**: a file holding one session's event log, as it stood when exported. Importing it creates an imported session.
- **Sidecar**: (planned, not built yet) the separate UI for browsing and replaying the event log. Replay happens only in the sidecar, never in the app.
- **MCP server**: exposes the event log and current state to agents as tools.
