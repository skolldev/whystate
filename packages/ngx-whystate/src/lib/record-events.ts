import { DestroyRef, inject } from '@angular/core';
import { Dispatcher } from '@ngrx/signals/events';
import { dispatchTracked, toEventDispatch } from './cause-stack';
import { WhyStateConnection } from './connection';

export function recordEvents(): void {
  const connection = inject(WhyStateConnection);
  const dispatcher = inject(Dispatcher);
  const dispatch = dispatcher.dispatch;
  let recording = true;
  const recorded: Dispatcher['dispatch'] = function (this: Dispatcher, ...args) {
    if (!recording || !isEvent(args[0])) return dispatch.apply(this, args);
    const event = toEventDispatch(args[0]);
    return dispatchTracked(event, (origin) => {
      connection.dispatched(event, origin);
      return dispatch.apply(this, args);
    });
  };
  dispatcher.dispatch = recorded;
  inject(DestroyRef).onDestroy(() => {
    recording = false;
    if (dispatcher.dispatch === recorded) dispatcher.dispatch = dispatch;
  });
}

function isEvent(value: unknown): value is { type: string; payload?: unknown } {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}
