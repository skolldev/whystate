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
   * or index (`items[*].blob`). The agent sees `{ $type: 'Excluded' }` there.
   * A change that touches only excluded paths isn't recorded at all, so the
   * method call that made it appears in the log only if it also makes a
   * change that is recorded.
   */
  // Not `SerializeOptions['exclude']`: the published types can't name the
  // protocol, which isn't published. Passing it to `serialize()` keeps it in step.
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
  // The probe sits in the props rather than with the wrappers, so it still
  // finds the instance if a release drops the wrappers. A probe already there
  // is an earlier withWhyState()'s, from a nested feature: pass the instance
  // on to it too.
  const props: Record<string | symbol, unknown> = { ...(store.props as object) };
  const probe = new InstanceProbe(props[INSTANCE_PROBE]);
  // Defined, not assigned, or the accessor would take `props` for the instance.
  Object.defineProperty(props, INSTANCE_PROBE, { value: probe, enumerable: true });
  const wrapped = { ...store, props: props as typeof store.props, methods: methods as typeof store.methods };

  return withHooks<Input>({
    onInit() {
      // ADR 27: the wrappers rely on how @ngrx/signals builds the store, which
      // it doesn't document. If a release drops them, every cause is unknown,
      // and ADR 15's advice to move withWhyState() would be wrong. A probe
      // that never found the instance can't check, so it stays silent.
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
      // The state's raw values as last recorded, key by key, so the effect
      // below can tell cheaply that nothing changed since.
      let lastRecorded: Record<string | symbol, unknown> = {};
      const record = (state: object, causeOf: () => Cause): Cause | undefined => {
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
            stack: captureStack(),
            ...(connection.route === undefined ? {} : { route: connection.route }),
            cause: recorded,
            time: Date.now(),
          },
          next,
        );
        return recorded;
      };
      // watchState runs synchronously inside every patchState, so each call is
      // its own change, and the cause stack and the call stack below still
      // show who made it.
      watchState(wrapped, (state) => {
        const cause = record(state, () => currentCause(tracked));
        if (cause?.confidence === 'unknown' && !wrappersDropped) {
          // ADR 15: a method defined after withWhyState(), or a call whystate
          // can't see, such as one from a hook or a signalMethod's effect.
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
      // State can change without a patchState, which alone notifies watchers:
      // withLinkedState's linkedSignal recomputing because a signal outside the
      // store changed, or a WritableSignal of its own set directly (ADR 14).
      // getState() reads, so tracks, every state signal, linked ones included.
      // Effects run later, so a patchState before this one runs still takes
      // the change in its own. Nothing tells what changed the source, so the
      // cause is unknown, whatever method is in flight. Destroyed with the
      // store's injector, as the watcher is.
      effect(() => {
        const state = getState(wrapped) as Record<string | symbol, unknown>;
        // The common case: rerun after a patchState the watcher recorded.
        if (Reflect.ownKeys(state).every((key) => Object.is(state[key], lastRecorded[key]))) return;
        untracked(() => record(state, () => ({ confidence: 'unknown' })));
      });
    },
    onDestroy() {
      tracked.destroyed();
      connection.storeDestroyed({ type: 'store-destroyed', storeId: id, time: Date.now() });
    },
  })(wrapped);
}

/** The `@ngrx/signals` versions whose way of building a store `withWhyState()` relies on (ADR 13, ADR 27). */
const SUPPORTED_NGRX_SIGNALS = '^22.0.0';

/**
 * The key of a hidden member `withWhyState()` adds to the store's props, so
 * that it can find the store instance they end up on.
 *
 * NgRx gives a feature and its hooks the members so far, never the instance.
 * But `signalStore` copies each member onto the instance by assignment, so an
 * accessor for this key on `Object.prototype` sees the instance as `this` when
 * the probe is copied onto it. The setter keeps nothing on the instance itself.
 */
const INSTANCE_PROBE = Symbol('whystate instance probe');

/** Learns the store instance that the props holding it were copied onto. */
class InstanceProbe {
  #instance: object | undefined;

  constructor(private readonly earlier?: unknown) {
    installProbeAccessor();
  }

  /**
   * The store instance, or undefined if the probe never saw it: when the
   * accessor couldn't be installed on `Object.prototype`, or `signalStore`
   * put the members on the instance without assigning them.
   */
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
    // A frozen Object.prototype, for example: the probe never sees the instance, so the check stays silent.
  }
}

/**
 * Whether `instance` exposes every wrapper in `methods` under its own name,
 * itself or inside the wrapper of a later `withWhyState()` on the same store.
 */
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

/** The method each wrapper runs, so a wrapper can be found inside a later `withWhyState()`'s. */
const innerMethods = new WeakMap<object, unknown>();

/** A function that runs `method` as a tracked call, and keeps its own properties (such as an `rxMethod`'s `destroy`). */
function wrapMethod(instance: TrackedInstance, name: string, method: (...args: unknown[]) => unknown) {
  const wrapper = Object.assign(function (this: unknown, ...args: unknown[]) {
    return callTracked(instance, name, method, this, args);
  }, method);
  innerMethods.set(wrapper, method);
  return wrapper;
}

/** How many of the app's frames a change's stack keeps, from the code that changed the state on: V8's default for a whole stack. */
const STACK_FRAMES = 10;

/**
 * Where the frames that aren't the app's live, which a change's stack leaves
 * out: those before the code that changed the state, whystate's own
 * (`captureStack`, the watcher), NgRx's (`patchState`, `notifyWatchers`,
 * `executeWatcher`) and Angular's (`untracked`), and those below it, such as
 * whystate's method wrapper and Angular's listeners. Each is
 * matched against a frame's whole line, so against its file location, as a
 * test run gives it (the packages' paths), an install (`node_modules/…`) or a
 * dev server that prebundles dependencies (anything under `…/vite/deps/`:
 * `ngx-whystate.js`, `@ngrx_signals.js`, and the files Vite splits shared
 * dependency code into, whose names change between versions: `chunk-<hash>.js`
 * once, `core-<hash>.js` for Angular's core on Angular 22).
 *
 * The demo's smoke test checks them against a real dev server, where NgRx's
 * and Angular's frames all come from `vite/deps/`, so it covers only that
 * pattern. The `ngx-whystate`, `@ngrx` and `@angular` patterns are covered by a
 * test run (`src/change-size.spec.ts`), not by a dev server, and an install
 * from `node_modules` by nothing.
 */
const INTERNAL_FRAMES: readonly RegExp[] = [
  /ngx-whystate[\\/]src[\\/]lib[\\/]/,
  /node_modules[\\/]ngx-whystate[\\/]/,
  /[\\/]ngx-whystate\.m?js\b/,
  /@ngrx[\\/_+]signals/,
  /@angular[\\/_+]core/,
  /[\\/]vite[\\/]deps[\\/]/,
];

/**
 * The app's frames of the current call stack: from the first frame that isn't
 * whystate's, NgRx's or Angular's on, so that it starts at the code that
 * changed the state, leaving out every frame of theirs below it too (such as
 * whystate's method wrapper, or Angular's event listener); empty if every
 * frame is theirs, as for a change made without a `patchState`. Without the
 * `Error` header line.
 *
 * Its own first frame says which file whystate is in, and the leading frames
 * in that file are whystate's even where no pattern knows the file: an app
 * that bundles whystate from source, as the demo does, has it in the app's
 * own bundle. They are skipped only when an internal frame (NgRx's) follows
 * them; a stack that never leaves that file isn't trimmed by it, rather than
 * started past the app's own frames.
 */
function captureStack(): string {
  // V8 keeps 10 frames by default, about as many as the internal ones, so it
  // takes more here and keeps the first STACK_FRAMES from the code on. Other
  // engines have no such limit to set.
  const v8 = Error as ErrorConstructor & { stackTraceLimit?: number };
  const limit = v8.stackTraceLimit;
  if (typeof limit === 'number') v8.stackTraceLimit = STACK_FRAMES + 30;
  const stack = new Error().stack ?? '';
  if (typeof limit === 'number') v8.stackTraceLimit = limit;
  const lines = stack.split('\n');
  // V8 starts with a header line (`Error`); Firefox and Safari don't.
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

/**
 * The file (a URL or a path, with any query) a stack frame's line names, or
 * undefined if it names none. Reads V8's `    at f (file:1:2)` and
 * `    at file:1:2`, Firefox's and Safari's `f@file:1:2`, and a bare
 * `file:1:2`, as Safari may give an anonymous function.
 */
function frameFile(line: string | undefined): string | undefined {
  const text = line?.trimEnd() ?? '';
  return (/[\s(@]([^\s()]+?):\d+:\d+\)?$/.exec(text) ?? /^([^\s()]+?):\d+:\d+$/.exec(text))?.[1];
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
