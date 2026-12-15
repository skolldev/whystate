# 38. Test details

Status: accepted (2026-12-15)

Decisions about the tests that stood in code comments until ADR 31. `docs/agents/testing.md` is the guide to writing one, and holds the environment traps.

## Seam 1
- A "second tab" in a test clears `sessionStorage` before it opens the app, because a new tab starts with none, and restores the first tab's afterwards.
- A test that reads entries after many quick changes first waits for the last change's effect on the state. The log can take the expected shape before the last changes arrive, which then evict its oldest entries (`retention.spec.ts`).
- Stores change synchronously, so any two entries can share a millisecond. An expectation on a time `since` is computed from the entries' own times.
- A value with an own `__proto__` key is compared as JSON text, because an object literal's `__proto__` sets the prototype.
- `signal-method.spec.ts` guards what the README says under "When the cause is unknown": NgRx runs a `signalMethod`'s function within the call for a plain value, but later, from an effect, for a signal.

## Seam 2
- `list_entries` fails until the app has connected, so the fixture polls with the error as the value, and a timeout shows why.
- The demo's fake backend answers a search sooner than the featured products. Refreshing both at once then always has one answer arrive while both are in flight, which is how the test gets an `ambiguous` cause.

## The orchestrator's tests
- CI turns a skipped sandbox test into a failure: a guard that skips where it matters guards nothing.
- Whether a merge is in progress is asked with `git rev-parse --verify MERGE_HEAD`. `.git/MERGE_HEAD` isn't there in a linked worktree.
