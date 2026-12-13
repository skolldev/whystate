# 16. Causes: full chains, confidence levels, events, stack traces

Status: accepted (2026-12-12)

## Decision
- A cause is the full chain of method calls, across stores (e.g. `checkout > clearCart`).
- Every change has a confidence level:
  - `exact`: synchronous, inside a wrapped method.
  - `likely`: exactly one async method on the store is still running.
  - `ambiguous`: several are running; the candidates are listed.
  - `unknown`: no candidate.
- Promises and `rxMethod` calls are tracked until they finish.
  - Revised in #61: how `rxMethod` calls are tracked is now recorded in ADR 28, with its limits and the undocumented behaviour it depends on. #9 built the mechanism without an ADR, so nothing named the test that guards it.
- When the NgRx events plugin is used, every event is logged as its own entry. Changes made by `withReducer` take the event as an `exact` cause.
  - Revised in #10: events are tapped by wrapping `dispatch` on the app's global `Dispatcher`, not with `inject(Events).on()`. `Events` emits only after the reducers have run, so the event would be logged after its changes and could not be on the cause stack while they happen. The wrapper logs the event first and keeps it on the cause stack while its reducers run, so a method that dispatches an event gives a chain such as `checkout > [Order] placed`.
  - Revised in #159: `withEventHandlers` changes, and the events their handlers emit, take the event they react to as an `exact` cause, also for an event dispatched while another is delivered: while the wrapped `dispatch` runs, `queueScheduler.schedule`, on which NgRx delivers to `Events`, is swapped for one that runs the delivery with the chain captured at dispatch time. This relies on NgRx (checked on 22.0.1) delivering to `Events` with `queueScheduler.schedule`, and on rxjs letting that method be replaced on the `queueScheduler` instance; the nested-dispatch test in `packages/ngx-whystate/src/event-handlers.spec.ts` fails if either changes.
- Every change captures a stack trace. The daemon maps it back to source files only on request, using the dev server's source maps.

## Why
Agents take reported causes at face value, so we report how sure we are rather than guessing.
