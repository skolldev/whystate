import { Observable, isObservable, type Subscription } from 'rxjs';
import { serialize, type Call, type Cause, type EventDispatch } from '@whystate/protocol';

/**
 * The wrapped store methods running right now, and the NgRx events being
 * dispatched, outermost first. One stack for all inspected stores, so a method
 * that calls into another store, or dispatches an event another store reduces,
 * shows up as a chain (`checkout > clearCart`, `checkout > [Order] placed`).
 * JavaScript runs one call at a time, so a change made while it is non-empty
 * was made by the innermost call.
 */
const stack: Call[] = [];

/** One inspected store instance, as the cause stack sees it. */
export class TrackedInstance {
  /**
   * The chains of this instance's async calls still in flight (ADR 16), in the
   * order they started. A chain ends with the async call itself.
   */
  readonly inFlight = new Set<Call[]>();

  constructor(readonly id: string) {}
}

/**
 * Runs `method` with `args` as a call of `name` on `instance`, keeping `this`.
 * A call that returns a promise stays in flight until the promise settles, and
 * an `rxMethod` call with a plain value until the work it started completes,
 * errors or is cancelled. An `rxMethod` given a signal or an observable is
 * never in flight: it connects the input rather than starting one piece of
 * work, and would otherwise stay a candidate for as long as the input lives.
 */
export function callTracked<T>(instance: TrackedInstance, name: string, method: (...args: unknown[]) => T, self: unknown, args: unknown[]): T {
  // Serialized now, so a method that mutates its arguments can't change what is recorded.
  stack.push({ storeId: instance.id, method: name, args: args.map((arg) => serialize(arg)) });
  const chain = [...stack];
  try {
    if (isRxMethod(method)) {
      if (args.length > 0 && (typeof args[0] === 'function' || isObservable(args[0]))) return method.apply(self, args);
      const { result, opened } = subscriptionsDuring(() => method.apply(self, args));
      untilClosed(opened, putInFlight(instance, chain));
      return result;
    }
    const result = method.apply(self, args);
    // The caller gets a promise that settles after this call leaves the
    // in-flight set, so code awaiting it doesn't count it as still running.
    // Returning that promise rather than watching the original keeps an
    // ignored rejection reported as unhandled.
    if (isPromise(result)) return result.finally(putInFlight(instance, chain)) as T;
    return result;
  } finally {
    stack.pop();
  }
}

/**
 * Runs `dispatch` as the dispatch of `event`, so that the changes its reducers
 * make synchronously have it in their chain.
 */
export function dispatchTracked<T>(event: EventDispatch, dispatch: () => T): T {
  stack.push(event);
  try {
    return dispatch();
  } finally {
    stack.pop();
  }
}

/** An event as a cause's chain and the event log show it: its type, and its payload serialized like state. */
export function toEventDispatch(event: { type: string; payload?: unknown }): EventDispatch {
  return event.payload === undefined ? { event: event.type } : { event: event.type, payload: serialize(event.payload) };
}

/** The cause of a change made right now to `instance`. */
export function currentCause(instance: TrackedInstance): Cause {
  if (stack.length > 0) return { confidence: 'exact', calls: [...stack] };
  const candidates = [...instance.inFlight];
  if (candidates.length === 0) return { confidence: 'unknown' };
  if (candidates.length === 1) return { confidence: 'likely', calls: candidates[0]! };
  return { confidence: 'ambiguous', candidates };
}

/** Puts `chain` in flight on `instance`, and returns the function that ends it. */
function putInFlight(instance: TrackedInstance, chain: Call[]): () => void {
  instance.inFlight.add(chain);
  return () => instance.inFlight.delete(chain);
}

/**
 * Calls `done` once every subscription in `opened` has closed, or ends the
 * call at once if they all closed already (the work was synchronous).
 */
function untilClosed(opened: Subscription[], done: () => void): void {
  const open = opened.filter((subscription) => !subscription.closed);
  let remaining = open.length;
  if (remaining === 0) {
    done();
    return;
  }
  for (const subscription of open) {
    subscription.add(() => {
      remaining -= 1;
      if (remaining === 0) done();
    });
  }
}

/**
 * Runs `run` and returns the RxJS subscriptions opened while it ran. An
 * `rxMethod` pushes its input into a pipeline that was subscribed when the
 * store was created, so the work one call starts can only be seen as the
 * subscriptions the pipeline opens in reaction (such as `switchMap`'s inner
 * observable). They close when that work completes, errors or is cancelled.
 * Work the pipeline starts later, such as after `debounceTime` or queued by
 * `concatMap`, opens nothing during the call, so the call ends at once and
 * that work's changes come out `unknown`.
 *
 * `Observable.prototype.subscribe` is swapped only for the length of the call.
 */
function subscriptionsDuring<T>(run: () => T): { result: T; opened: Subscription[] } {
  const opened: Subscription[] = [];
  const prototype = Observable.prototype as { subscribe: (...args: unknown[]) => Subscription };
  const subscribe = prototype.subscribe;
  prototype.subscribe = function (this: Observable<unknown>, ...args: unknown[]) {
    const subscription = subscribe.apply(this, args);
    opened.push(subscription);
    return subscription;
  };
  try {
    return { result: run(), opened };
  } finally {
    prototype.subscribe = subscribe;
  }
}

/** Whether `method` is an `rxMethod`: a function with its own `destroy`, as `rxMethod()` returns. */
function isRxMethod(method: unknown): boolean {
  return typeof method === 'function' && typeof (method as { destroy?: unknown }).destroy === 'function';
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function' &&
    typeof (value as { finally?: unknown }).finally === 'function'
  );
}
