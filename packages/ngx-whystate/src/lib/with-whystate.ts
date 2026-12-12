import { inject } from '@angular/core';
import { getState, watchState, withHooks } from '@ngrx/signals';
import { diff, serialize, storeId } from '@whystate/protocol';
import { WhyStateConnection } from './connection';

/**
 * Records every state change of the store under `name` (e.g. `'cart'`). Put
 * it last in the store. Needs `provideWhyState()` in the app; does nothing
 * outside dev mode.
 */
export function withWhyState(name: string) {
  return withHooks((store) => {
    if (!(typeof ngDevMode === 'undefined' || ngDevMode)) return {};
    const connection = inject(WhyStateConnection, { optional: true });
    if (!connection) return {};

    const instance = connection.nextInstance(name);
    const id = storeId(name, instance);
    return {
      onInit() {
        let previous = serialize(getState(store));
        connection.send({ type: 'store-created', storeId: id, name, instance, state: previous, time: Date.now() });
        watchState(store, (state) => {
          const next = serialize(state);
          const patch = diff(previous, next);
          previous = next;
          if (patch.length > 0) connection.send({ type: 'change', storeId: id, patch, time: Date.now() });
        });
      },
      onDestroy() {
        connection.send({ type: 'store-destroyed', storeId: id, time: Date.now() });
      },
    };
  });
}
