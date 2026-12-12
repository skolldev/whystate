import { inject } from '@angular/core';
import { getState, watchState, withHooks } from '@ngrx/signals';
import { diff, serialize, storeId, type SerializeOptions } from '@whystate/protocol';
import { WhyStateConnection } from './connection';

export interface WithWhyStateOptions {
  /**
   * Paths of the state to keep out of the log, such as large caches or blobs.
   * Written as in `get_state` (`cache`, `items[0].blob`); `*` matches any key
   * or index (`items[*].blob`). The agent sees `{ $type: 'Excluded' }` there.
   */
  exclude?: SerializeOptions['exclude'];
}

/**
 * Records every state change of the store under `name` (e.g. `'cart'`). Put
 * it last in the store. Needs `provideWhyState()` in the app; does nothing
 * outside dev mode.
 */
export function withWhyState(name: string, options: WithWhyStateOptions = {}) {
  return withHooks((store) => {
    if (!(typeof ngDevMode === 'undefined' || ngDevMode)) return {};
    const connection = inject(WhyStateConnection, { optional: true });
    if (!connection) return {};

    const instance = connection.nextInstance(name);
    const id = storeId(name, instance);
    const serializeState = (state: object) => serialize(state, { exclude: options.exclude });
    return {
      onInit() {
        let previous = serializeState(getState(store));
        connection.send({ type: 'store-created', storeId: id, name, instance, state: previous, time: Date.now() });
        watchState(store, (state) => {
          const next = serializeState(state);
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
