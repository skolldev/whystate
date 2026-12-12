import { Injector, inject } from '@angular/core';
import {
  getState,
  watchState,
  withHooks,
  type EmptyFeatureResult,
  type SignalStoreFeature,
  type SignalStoreFeatureResult,
} from '@ngrx/signals';
import { diff, serialize, storeId, type SerializeOptions } from '@whystate/protocol';
import { TrackedInstance, callTracked, currentCause } from './cause-stack';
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
 * Records every state change of the store under `name` (e.g. `'cart'`), with
 * the store method that caused it. Put it last in the store: it can only see
 * methods defined before it. Needs `provideWhyState()` in the app; does
 * nothing outside dev mode.
 *
 * Only calls through the store instance are seen: from outside, through
 * `this`, or from another store that injected it. A method calling another
 * through the `store` a `withMethods()` factory received calls the original,
 * so the chain shows only the outer method.
 *
 * A change made later by a method's async work, after an `await` or inside an
 * `rxMethod` pipeline, is put down to the method calls of this instance still
 * in flight: `likely` with one, `ambiguous` with several.
 */
export function withWhyState<Input extends SignalStoreFeatureResult>(
  name: string,
  options: WithWhyStateOptions = {},
): SignalStoreFeature<Input, EmptyFeatureResult> {
  // Runs once per store instance, in its injection context. The work sits
  // inside the check rather than after an early return, so production bundles
  // drop it (see provideWhyState).
  return (store) => {
    if (typeof ngDevMode === 'undefined' || ngDevMode) return recordStore(store, name, options);
    return store;
  };
}

/** What `withWhyState(name, options)` does to a store instance in dev mode. */
function recordStore<Input extends SignalStoreFeatureResult>(
  store: Parameters<SignalStoreFeature<Input, EmptyFeatureResult>>[0],
  name: string,
  options: WithWhyStateOptions,
): ReturnType<SignalStoreFeature<Input, EmptyFeatureResult>> {
  const connection = inject(WhyStateConnection, { optional: true });
  if (!connection) return store;

  const instance = connection.nextInstance(name);
  const id = storeId(name, instance);
  const tracked = new TrackedInstance(id);
  const component = providingComponent(inject(Injector));
  const serializeState = (state: object) => serialize(state, { exclude: options.exclude });

  // Every method defined so far is replaced by a wrapper under the same name,
  // which the store instance then exposes instead. Built here rather than with
  // withMethods(), which warns that members cannot be overridden.
  const methods: Record<string | symbol, unknown> = { ...store.methods };
  for (const key of Reflect.ownKeys(methods)) {
    const method = methods[key];
    if (typeof method === 'function') methods[key] = wrapMethod(tracked, String(key), method as (...args: unknown[]) => unknown);
  }
  const wrapped = { ...store, methods: methods as typeof store.methods };

  return withHooks<Input>({
    onInit() {
      let previous = serializeState(getState(wrapped));
      let changes = 0;
      connection.storeCreated({
        type: 'store-created',
        storeId: id,
        name,
        instance,
        ...(component === undefined ? {} : { component }),
        state: previous,
        time: Date.now(),
      });
      // watchState runs synchronously inside every patchState, so each call is
      // its own change, and the cause stack and the call stack below still
      // show who made it.
      watchState(wrapped, (state) => {
        const next = serializeState(state);
        const patch = diff(previous, next);
        previous = next;
        if (patch.length === 0) return;
        changes += 1;
        const cause = currentCause(tracked);
        if (cause.confidence === 'unknown') {
          // ADR 15: the usual reason is a method defined after withWhyState().
          connection.warnOnce(
            `uncaused:${name}`,
            `whystate: ${id} changed outside any of its methods, so the change's cause is unknown. ` +
              `If the store defines methods after withWhyState(), move withWhyState() to the end of the store.`,
          );
        }
        connection.changed(
          {
            type: 'change',
            storeId: id,
            patch,
            ...(changes % connection.snapshotEvery === 0 ? { state: next } : {}),
            stack: captureStack(),
            ...(connection.route === undefined ? {} : { route: connection.route }),
            cause,
            time: Date.now(),
          },
          next,
        );
      });
    },
    onDestroy() {
      connection.storeDestroyed({ type: 'store-destroyed', storeId: id, time: Date.now() });
    },
  })(wrapped);
}

/** A function that runs `method` as a tracked call, and keeps its own properties (such as an `rxMethod`'s `destroy`). */
function wrapMethod(instance: TrackedInstance, name: string, method: (...args: unknown[]) => unknown) {
  return Object.assign(function (this: unknown, ...args: unknown[]) {
    return callTracked(instance, name, method, this, args);
  }, method);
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
