import { Injector, effect, inject, untracked } from '@angular/core';
import {
  getState,
  watchState,
  withHooks,
  type EmptyFeatureResult,
  type SignalStoreFeature,
  type SignalStoreFeatureResult,
} from '@ngrx/signals';
import { diff, serialize, storeId, type Cause } from '@whystate/protocol';
import { TrackedInstance, callTracked, currentCause } from './cause-stack';
import { WhyStateConnection } from './connection';

export interface WithWhyStateOptions {
  /**
   * Paths of the state to keep out of the log, such as large caches or blobs.
   * Written as in `get_state` (`cache`, `items[0].blob`); `*` matches any key
   * or index (`items[*].blob`). A key that contains a dot or a bracket is
   * quoted (`users["ada@example.com"].phone`), and `["*"]` is the key `*`
   * itself. The agent sees `{ $type: 'Excluded' }` there.
   * A change that touches only excluded paths isn't recorded at all, so the
   * method call that made it appears in the log only if it also makes a
   * change that is recorded.
   */
  exclude?: readonly string[];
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
 * so the chain shows only the outer method. Calls from hooks before withWhyState(),
 * and a `signalMethod` bound to a signal, aren't seen: their changes are
 * `unknown` (README, "When the cause is unknown"), unless the app names the
 * work with `causedBy()`.
 *
 * A change made later by a method's async work, after an `await` or inside an
 * `rxMethod` pipeline, is put down to the method calls of this instance still
 * in flight: `likely` with one, `ambiguous` with several.
 *
 * State that changes without a `patchState`, such as `withLinkedState`
 * following another store's state, is recorded on its own when effects next
 * run, as `unknown`.
 */
export function withWhyState<Input extends SignalStoreFeatureResult>(
  name: string,
  options: WithWhyStateOptions = {},
): SignalStoreFeature<Input, EmptyFeatureResult> {
  return (store) => {
    if (typeof ngDevMode === 'undefined' || ngDevMode) return recordStore(store, name, options);
    return store;
  };
}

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

  const methods: Record<string | symbol, unknown> = { ...store.methods };
  for (const key of Reflect.ownKeys(methods)) {
    const method = methods[key];
    if (typeof method === 'function') methods[key] = wrapMethod(tracked, String(key), method as (...args: unknown[]) => unknown);
  }
  const props: Record<string | symbol, unknown> = { ...(store.props as object) };
  const probe = new InstanceProbe(props[INSTANCE_PROBE]);
  Object.defineProperty(props, INSTANCE_PROBE, { value: probe, enumerable: true });
  const wrapped = { ...store, props: props as typeof store.props, methods: methods as typeof store.methods };

  return withHooks<Input>({
    onInit() {
      const wrappersDropped = probe.instance !== undefined && !hasWrappers(probe.instance, methods);
      if (wrappersDropped) {
        connection.warnOnce(
          `unwrappable:${name}`,
          `whystate: can't wrap the methods of ${name} stores on this version of @ngrx/signals, ` +
            `so their changes' causes will be unknown. whystate supports @ngrx/signals ${SUPPORTED_NGRX_SIGNALS}.`,
        );
      }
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
      let lastRecorded: Record<string | symbol, unknown> = {};
      const record = (state: object, causeOf: () => Cause, stackOf: () => string): Cause | undefined => {
        const next = serializeState(state);
        lastRecorded = state as Record<string | symbol, unknown>;
        const patch = diff(previous, next);
        previous = next;
        if (patch.length === 0) return undefined;
        changes += 1;
        const recorded = causeOf();
        connection.changed(
          {
            type: 'change',
            storeId: id,
            patch,
            ...(changes % connection.snapshotEvery === 0 ? { state: next } : {}),
            stack: stackOf(),
            ...(connection.route === undefined ? {} : { route: connection.route }),
            cause: recorded,
            time: Date.now(),
          },
          next,
        );
        return recorded;
      };
      watchState(wrapped, (state) => {
        const cause = record(state, () => currentCause(tracked), captureStack);
        if (cause?.confidence === 'unknown' && !wrappersDropped) {
          connection.warnOnce(
            `uncaused:${name}`,
            `whystate: ${id} changed outside any of its methods, so the change's cause is unknown. ` +
              `Either the store defines methods after withWhyState() (move it to the end of the store), ` +
              `or the change came from a hook, an effect, a signalMethod or rxMethod bound to a signal, ` +
              `a timer, a DOM listener, or async work after a delay or debounce; ` +
              `name such work with causedBy(label, fn), and see "When the cause is unknown" in the ngx-whystate README.`,
          );
        }
      });
      effect(() => {
        const state = getState(wrapped) as Record<string | symbol, unknown>;
        if (Reflect.ownKeys(state).every((key) => Object.is(state[key], lastRecorded[key]))) return;
        untracked(() => record(state, () => ({ confidence: 'unknown', withoutPatchState: true }), () => ''));
      });
    },
    onDestroy() {
      tracked.destroyed();
      connection.storeDestroyed({ type: 'store-destroyed', storeId: id, time: Date.now() });
    },
  })(wrapped);
}

const SUPPORTED_NGRX_SIGNALS = '^22.0.0';

const INSTANCE_PROBE = Symbol('whystate instance probe');

class InstanceProbe {
  #instance: object | undefined;

  constructor(private readonly earlier?: unknown) {
    installProbeAccessor();
  }

  get instance(): object | undefined {
    return this.#instance;
  }

  set instance(instance: object) {
    this.#instance = instance;
    if (this.earlier instanceof InstanceProbe) this.earlier.instance = instance;
  }
}

let probeAccessorInstalled = false;

function installProbeAccessor(): void {
  if (probeAccessorInstalled) return;
  try {
    Object.defineProperty(Object.prototype, INSTANCE_PROBE, {
      configurable: true,
      enumerable: false,
      get: () => undefined,
      set(this: object, value: unknown) {
        if (value instanceof InstanceProbe) value.instance = this;
      },
    });
    probeAccessorInstalled = true;
  } catch {
  }
}

function hasWrappers(instance: object, methods: Record<string | symbol, unknown>): boolean {
  return Reflect.ownKeys(methods).every((key) => {
    let member = (instance as Record<string | symbol, unknown>)[key];
    while (member !== methods[key]) {
      member = typeof member === 'function' ? innerMethods.get(member) : undefined;
      if (member === undefined) return false;
    }
    return true;
  });
}

const innerMethods = new WeakMap<object, unknown>();

function wrapMethod(instance: TrackedInstance, name: string, method: (...args: unknown[]) => unknown) {
  const wrapper = Object.assign(function (this: unknown, ...args: unknown[]) {
    return callTracked(instance, name, method, this, args);
  }, method);
  innerMethods.set(wrapper, method);
  return wrapper;
}

const STACK_FRAMES = 10;

const INTERNAL_FRAMES: readonly RegExp[] = [
  /ngx-whystate[\\/]src[\\/]lib[\\/]/,
  /node_modules[\\/]ngx-whystate[\\/]/,
  /[\\/]ngx-whystate\.m?js\b/,
  /@ngrx[\\/_+]signals/,
  /@angular[\\/_+]core/,
  /[\\/]vite[\\/]deps[\\/]/,
];

function captureStack(): string {
  const v8 = Error as ErrorConstructor & { stackTraceLimit?: number };
  const limit = v8.stackTraceLimit;
  if (typeof limit === 'number') v8.stackTraceLimit = STACK_FRAMES + 30;
  const stack = new Error().stack ?? '';
  if (typeof limit === 'number') v8.stackTraceLimit = limit;
  const lines = stack.split('\n');
  if (lines[0]?.startsWith('Error')) lines.shift();
  const whystateFile = frameFile(lines[0]);
  let start = 0;
  while (whystateFile !== undefined && start < lines.length && frameFile(lines[start]) === whystateFile) start += 1;
  if (!isInternal(lines[start])) start = 0;
  return lines
    .slice(start)
    .filter((line) => line.trim() !== '' && !isInternal(line))
    .slice(0, STACK_FRAMES)
    .join('\n');
}

function isInternal(line: string | undefined): boolean {
  return line !== undefined && INTERNAL_FRAMES.some((pattern) => pattern.test(line));
}

function frameFile(line: string | undefined): string | undefined {
  const text = line?.trimEnd() ?? '';
  return (/[\s(@]([^\s()]+?):\d+:\d+\)?$/.exec(text) ?? /^([^\s()]+?):\d+:\d+$/.exec(text))?.[1];
}

function providingComponent(injector: Injector): string | undefined {
  try {
    const { _tNode: tNode, _lView: lView } = injector as unknown as NodeInjectorInternals;
    if (!tNode || !Array.isArray(lView) || !(tNode.componentOffset >= 0)) return undefined;
    const def = lView[1]?.data?.[tNode.directiveStart + tNode.componentOffset];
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
