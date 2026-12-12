# 28. How `rxMethod` calls are tracked

Status: accepted (2026-12-12)

## Decision
- A wrapped method is an `rxMethod` when it has its own `destroy` function, as the function `rxMethod()` returns does.
- For the length of each call given a plain value, `Observable.prototype.subscribe` is swapped to collect the subscriptions the pipeline opens in reaction, such as `switchMap`'s inner observable. The call stays in flight (ADR 16) until all of them have closed, because the work completed, errored or was cancelled. If none is open when the call returns, the work was synchronous and the call ends at once.
- A call given a signal or an observable is never in flight. It connects an input rather than starting one piece of work, and would otherwise stay a candidate for as long as the input lives.
- **Limits:**
  - Work that opens nothing during the call isn't tracked, so its changes come out `unknown`. This covers work started after `debounceTime`, work queued by `concatMap`, and work coming from a signal or observable input.
  - The app and `ngx-whystate` must resolve the same copy of rxjs. Otherwise the swapped prototype is not the one the pipeline subscribes through, and nothing is collected.
- **Undocumented dependencies:**
  - `rxMethod` subscribes its pipeline when the store is created, not on each call.
  - A plain value given to an `rxMethod` is pushed through that pipeline synchronously, within the call.
- **The guard:** the `with rxMethod` tests in `packages/ngx-whystate/src/async-causes.spec.ts` fail if either dependency changes, since the calls would no longer be seen in flight. They run against the pinned dev version of `@ngrx/signals` (ADR 27's version policy).

## Why
- Causes for `rxMethod` calls are promised by ADR 16, and an `rxMethod` returns nothing to watch: the pipeline is already subscribed, so the only sign of the work one call starts is the subscriptions it opens while the value goes through.
- Swapping the prototype only for the length of the call keeps the cost and the reach of the swap to the call itself. Methods are wrapped as ADR 27 describes.
- When tracking falls short, changes come out `unknown` rather than with a wrong cause, which ADR 16 allows.

