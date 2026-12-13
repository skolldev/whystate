# 15. Warn when withWhyState() is misplaced

Status: accepted (2026-12-12)

## Decision
- No `signalStore` replacement and no lint rule. In dev mode, warn when a change happens outside any wrapped method, which suggests methods were defined after `withWhyState()`.
  - Revised in #165: the warning still fires on the first change of a store whose cause is `unknown`, but it now also names the other common reasons, which a pilot found more often than a misplaced `withWhyState()`: a write or call from a hook, an `effect`, a `signalMethod` or `rxMethod` bound to a signal, a timer, a DOM listener, or async work after a delay or debounce. It points at the README's "When the cause is unknown". Changes recorded without a `patchState` (#160) don't trigger it.
