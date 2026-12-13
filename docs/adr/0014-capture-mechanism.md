# 14. How changes are captured

Status: accepted (2026-12-12), may be revised once measured

## Decision
- `withWhyState()` sits last in the store.
- A `watchState` watcher records every `patchState`.
  - Revised in #160: state can also change without a `patchState`, which alone notifies watchers: a `withLinkedState` slice recomputing because a signal outside the store changed, or its own `WritableSignal` set directly. An Angular `effect` that reads the whole state records such a change on its own, as `unknown`, when effects next run. A `patchState` before then still takes the change into its own; that window is accepted.
- The feature keeps the previous state, computes a JSON patch in the app and sends only that, with a full snapshot every N changes.
- Every method defined earlier is wrapped to record causes (ADR 27).
