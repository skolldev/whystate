import { DestroyRef, inject } from '@angular/core';
import { Dispatcher } from '@ngrx/signals/events';
import { dispatchTracked, toEventDispatch } from './cause-stack';
import { WhyStateConnection } from './connection';

/**
 * Records the NgRx events dispatched to the app's global dispatcher, if it uses
 * the events plugin. Runs in an injection context at startup.
 *
 * It taps `dispatch` on the global `Dispatcher` rather than the `Events`
 * stream: `Events` emits only after the reducers have run, while the event
 * must be logged before the changes it causes, and must be on the cause stack
 * while its `withReducer` handlers run, so their changes have it as their
 * `exact` cause. `dispatchTracked` also puts it back while it is delivered to
 * `Events`, for its `withEventHandlers` handlers. Events dispatched to a component's own dispatcher
 * (`provideDispatcher()`) without the `global` or `parent` scope never reach
 * the global one, so they aren't recorded; neither are ones sent to a parent
 * component's dispatcher with the `parent` scope.
 *
 * An app that doesn't use the events plugin only gets an idle `Dispatcher`.
 */
export function recordEvents(): void {
  const connection = inject(WhyStateConnection);
  const dispatcher = inject(Dispatcher);
  const dispatch = dispatcher.dispatch;
  let recording = true;
  const recorded: Dispatcher['dispatch'] = function (this: Dispatcher, ...args) {
    // Something that isn't an event goes to NgRx untouched, to fail there as it would without us.
    if (!recording || !isEvent(args[0])) return dispatch.apply(this, args);
    const event = toEventDispatch(args[0]);
    return dispatchTracked(event, (origin) => {
      connection.dispatched(event, origin);
      return dispatch.apply(this, args);
    });
  };
  dispatcher.dispatch = recorded;
  // The global dispatcher can outlive the app, as it does between tests: put
  // the original back, or pass events through if something wrapped ours since.
  inject(DestroyRef).onDestroy(() => {
    recording = false;
    if (dispatcher.dispatch === recorded) dispatcher.dispatch = dispatch;
  });
}

function isEvent(value: unknown): value is { type: string; payload?: unknown } {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}
