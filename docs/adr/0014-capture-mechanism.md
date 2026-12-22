# 14. How changes are captured

Status: accepted (2026-12-12), may be revised once measured

## Decision
- `withWhyState()` sits last in the store.
- A `watchState` watcher records every `patchState`.
  - Revised in #160: state can also change without a `patchState`, which alone notifies watchers: a `withLinkedState` slice recomputing because a signal outside the store changed, or its own `WritableSignal` set directly. An Angular `effect` that reads the whole state records such a change on its own, as `unknown`, when effects next run. A `patchState` before then still takes the change into its own; that window is accepted. This relies on `watchState` watchers running only from `patchState` and on `getState()` reading every state signal, linked ones included (checked on @ngrx/signals 22.0.1); the first test in `packages/ngx-whystate/src/linked-state.spec.ts` fails if either changes.
  - Built in #234: the effect marks such a change's cause `withoutPatchState`, and records it without a stack: the effect runs after the change, so its stack shows what flushed the effects, not what changed the state. ADR 16 says what an agent sees. One case is marked wrongly, and accepted: when a `watchState` watcher the app registered before whystate's throws, `patchState` never reaches whystate's watcher, and the effect records that change as made without a `patchState`. Nothing whystate can see tells the two apart, and the app's own error is reported.
- The feature keeps the previous state, computes a JSON patch in the app and sends only that, with a full snapshot every N changes.
  - Revised in #168: an array whose elements were only removed from one end and added at the other, or added and removed at the same end (a push, an unshift, a sliding window), is patched with a `remove` or `add` per element, not replaced whole; any other changed array still is. Detection is linear: no longest common subsequence. Because adding or removing an element moves the ones after it, the daemon counts such an operation as touching every later index of the array, so `list_changes`' path filter, `path_history` and `find_first` on an element's path still see the change.
- Every method defined earlier is wrapped to record causes (ADR 27).
