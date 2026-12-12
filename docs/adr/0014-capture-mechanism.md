# 14. How changes are captured

Status: accepted (2026-12-12), may be revised once measured

## Decision
- `withWhyState()` sits last in the store.
- A `watchState` watcher records every `patchState`.
- The feature keeps the previous state, computes a JSON patch in the app and sends only that, with a full snapshot every N changes.
- Every method defined earlier is wrapped to record causes (ADR 27).
