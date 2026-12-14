# 16. Causes: full chains, confidence levels, events, stack traces

Status: accepted (2026-12-12)

## Decision
- A cause is the full chain of method calls, across stores (e.g. `checkout > clearCart`).
  - Revised in #166: an app can name work no method call explains, such as a timer, a DOM listener or a `signalMethod` bound to a signal, with `causedBy(label, fn)` from `ngx-whystate`. The label is a link in the chain like a method call, pushed on the cause stack while `fn` runs, so what `fn` does synchronously is `exact` (`telemetry sampler > applyTelemetry`). It is `exact` rather than a lower confidence because the label is as certain as a method call: the app said what the work is, and only synchronous work is labelled. Promises `fn` returns aren't tracked. Hooks and `signalMethod`s bound to a signal stay unwrapped: NgRx gives no point to hook around them (#166, README "When the cause is unknown").
- Every change has a confidence level:
  - `exact`: synchronous, inside a wrapped method.
    - Revised in #166: also synchronous inside `causedBy(label, fn)`, with the label in the chain (see the note on chains above).
  - `likely`: exactly one async method on the store is still running.
  - `ambiguous`: several are running; the candidates are listed.
  - `unknown`: no candidate.
- Promises and `rxMethod` calls are tracked until they finish.
  - Revised in #61: how `rxMethod` calls are tracked is now recorded in ADR 28, with its limits and the undocumented behaviour it depends on. #9 built the mechanism without an ADR, so nothing named the test that guards it.
- When the NgRx events plugin is used, every event is logged as its own entry. Changes made by `withReducer` take the event as an `exact` cause.
  - Revised in #10: events are tapped by wrapping `dispatch` on the app's global `Dispatcher`, not with `inject(Events).on()`. `Events` emits only after the reducers have run, so the event would be logged after its changes and could not be on the cause stack while they happen. The wrapper logs the event first and keeps it on the cause stack while its reducers run, so a method that dispatches an event gives a chain such as `checkout > [Order] placed`.
  - Revised in #159: `withEventHandlers` changes, and the events their handlers emit, take the event they react to as an `exact` cause, also for an event dispatched while another is delivered: while the wrapped `dispatch` runs, `queueScheduler.schedule`, on which NgRx delivers to `Events`, is swapped for one that runs the delivery with the chain captured at dispatch time. This relies on NgRx (checked on 22.0.1) delivering to `Events` with `queueScheduler.schedule`, and on rxjs letting that method be replaced on the `queueScheduler` instance; the nested-dispatch test in `packages/ngx-whystate/src/event-handlers.spec.ts` fails if either changes.
  - Revised in #167: an event dispatched outside any method, event or label, such as from an `rxMethod` callback after the backend answers, gets the async calls in flight at that moment as its origin. An event belongs to no store, so the candidates are the calls in flight on every live store instance, in the order they started. With one, the event's entry has a `likely` cause with that call's chain, and the changes made while it is dispatched or delivered (its reducers, its handlers and the events they emit) are `likely` with the chain `commitPlan > [Contracts] planCommitted`; with several, `ambiguous`, each candidate's chain followed by the event's. With none, as before: the event starts its own chain and its changes are `exact`. An event dispatched inside a method or another event keeps its known chain and gets no origin. Without this, "what did `commitPlan` change?" missed everything its confirmation event did, and those changes were `exact` with a chain that hid where they came from. An async method called while such an event is on the stack is in flight with each candidate's chain, so its later changes keep the guess.
- Every change captures a stack trace. The daemon maps it back to source files only on request, using the dev server's source maps.
  - Revised in #168: stacks aren't mapped to source; their frames point at the dev server's bundles. No tool did it, and it can be asked for again when an agent needs it. The stack now starts at the first frame outside whystate, `@ngrx/signals` and `@angular/core`, matched by file location (the list is `INTERNAL_FRAMES` in `with-whystate.ts`), or is kept whole if every frame is theirs. In the Helm pilot their eight leading frames made up most of every stack, and stacks most of an export.

## Why
Agents take reported causes at face value, so we report how sure we are rather than guessing.
