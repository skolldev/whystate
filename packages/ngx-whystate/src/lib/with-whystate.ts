import { Injector, inject } from '@angular/core';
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
    const component = providingComponent(inject(Injector));
    const serializeState = (state: object) => serialize(state, { exclude: options.exclude });
    return {
      onInit() {
        let previous = serializeState(getState(store));
        let changes = 0;
        connection.send({
          type: 'store-created',
          storeId: id,
          name,
          instance,
          ...(component === undefined ? {} : { component }),
          state: previous,
          time: Date.now(),
        });
        // watchState runs synchronously inside every patchState, so each call is
        // its own change and the stack below still shows who made it.
        watchState(store, (state) => {
          const next = serializeState(state);
          const patch = diff(previous, next);
          previous = next;
          if (patch.length === 0) return;
          changes += 1;
          connection.send({
            type: 'change',
            storeId: id,
            patch,
            ...(changes % connection.snapshotEvery === 0 ? { state: next } : {}),
            stack: captureStack(),
            ...(connection.route === undefined ? {} : { route: connection.route }),
            time: Date.now(),
          });
        });
      },
      onDestroy() {
        connection.send({ type: 'store-destroyed', storeId: id, time: Date.now() });
      },
    };
  });
}

/** The current call stack, without the `Error` header line. */
function captureStack(): string {
  const stack = new Error().stack ?? '';
  return stack.startsWith('Error\n') ? stack.slice('Error\n'.length) : stack;
}

/**
 * The class name of the component whose `providers` (or `viewProviders`)
 * created the store, or undefined for stores from an environment injector.
 *
 * Angular has no public API for this, so it reads the node injector's internals
 * (`_tNode`, `_lView`), as Angular's own debug utilities do. Any surprise in
 * their shape gives undefined rather than an error.
 */
function providingComponent(injector: Injector): string | undefined {
  try {
    const { _tNode: tNode, _lView: lView } = injector as unknown as NodeInjectorInternals;
    if (!tNode || !Array.isArray(lView) || !(tNode.componentOffset >= 0)) return undefined;
    // An LView holds its TView at index 1; a TView's data holds the node's directive defs.
    const def = lView[1]?.data?.[tNode.directiveStart + tNode.componentOffset];
    // The compiler records the class name in dev mode; bundlers may rename the class itself.
    const name = def?.debugInfo?.className ?? def?.type?.name;
    return typeof name === 'string' && name !== '' ? name : undefined;
  } catch {
    return undefined;
  }
}

interface NodeInjectorInternals {
  _tNode?: { componentOffset: number; directiveStart: number };
  _lView?: [unknown, { data?: (ComponentDefInternals | undefined)[] } | undefined];
}

interface ComponentDefInternals {
  type?: { name?: unknown };
  debugInfo?: { className?: unknown };
}
