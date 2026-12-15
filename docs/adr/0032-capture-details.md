# 32. Capture details in `ngx-whystate`

Status: accepted (2026-12-15)

Decisions that stood in code comments until ADR 31. ADRs 10, 14, 16, 27 and 28 hold the mechanisms; this holds the details they leave out.

## Causes (`cause-stack.ts`, `record-events.ts`)
- There is one cause stack for all recorded stores, so a call into another store shows up as a chain. JavaScript runs one call at a time, so a change made while the stack is non-empty was made by its innermost call.
- Arguments are serialized when the call starts, so a method that mutates them can't change what is recorded.
- A method that returns a promise gives its caller `result.finally(…)`, not the original promise. Code awaiting it then runs after the call has left the in-flight set, and an ignored rejection is still reported as unhandled.
- While `queueScheduler.schedule` is swapped (ADR 16, #159), only work with no delay is wrapped: delayed work runs on a timer, after the chain is over. The swap lasts for the outermost tracked dispatch, which normally runs every delivery it queued. The exception is a dispatch made from work already running on `queueScheduler`, whose delivery waits until the dispatch returns. The scheduled work carries its own chain and origins, so it is right in both cases.
- Only events that reach the app's global dispatcher are recorded. One sent to a component's own dispatcher (`provideDispatcher()`) reaches it with the `global` scope, or with `parent` if the parent is the global one.
- A value that isn't an event goes to NgRx untouched, to fail there as it would without whystate.
- The global `Dispatcher` can outlive the app, as it does between tests. On destroy the original `dispatch` is put back, or, if something has wrapped ours since, ours only passes events through.

## Navigations (`record-navigations.ts`)
- A route counts from `ResolveEnd`, not `NavigationEnd`. Guards and resolvers have passed and the new page is about to be created, so changes made while it starts up are recorded on it and not on the page before.
- `ROUTES` is checked before `Router` is injected. Without a router, injecting it would create one the app doesn't use.

## The connection (`connection.ts`)
- It is created at startup by an environment initializer, so the session shows up before any store exists.
- **A full buffer** drops its oldest change and folds it into that store's buffered announcement, so the changes kept still apply to the right state. With no change to drop, it loses its oldest message.
- **After a dropped connection** every store instance the daemon has heard of is announced again, ahead of the buffer, with the state the daemon last heard (`LiveStore.sent`), not the newest one. A daemon that restarted can then apply the buffered changes.
- Focus is never buffered, because a late one would be stale. It is sent again on connect if the document has focus.
- `sessionStorage` can be disabled. The session id then lasts for one page load, and so do the instance counters, so ids still don't collide. This is why those `catch` blocks are empty.

## The store (`with-whystate.ts`)
- The probe that finds the store instance (ADR 27) sits in the store's props, not with the wrappers, so it still works if a release of NgRx drops the wrappers. It is added with `Object.defineProperty`: an assignment would trigger its own accessor with the props object as the instance. A probe already there belongs to an earlier `withWhyState()`, and the new one passes the instance on to it.
- `watchState` runs synchronously inside each `patchState`, so each call is one change, and the cause stack and call stack still show who made it.
- A wrapper copies the own properties of the method it wraps, such as an `rxMethod`'s `destroy`.

## Stacks (`captureStack`)
- V8 keeps 10 frames by default, about as many as whystate's, NgRx's and Angular's own. `Error.stackTraceLimit` is raised for the one capture and put back, and the first 10 app frames are kept.
- Firefox and Safari have no such limit and no `Error` header line. `frameFile` reads their frame format as well as V8's.
