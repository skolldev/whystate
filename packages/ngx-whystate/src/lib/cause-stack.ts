import { Observable, isObservable, queueScheduler, type SchedulerAction, type Subscription } from 'rxjs';
import { serialize, type Call, type Cause, type EventDispatch, type GuessedCause } from '@whystate/protocol';

/**
 * The wrapped store methods running right now, the NgRx events being
 * dispatched, and the `causedBy` labels whose work is running, outermost first. One stack for all inspected stores, so a method
 * that calls into another store, or dispatches an event another store reduces,
 * shows up as a chain (`order.checkout > cart.clearCart`, `order.checkout > [Order] placed`).
 * JavaScript runs one call at a time, so a change made while it is non-empty
 * was made by the innermost call.
 */
const stack: Call[] = [];

/**
 * The candidate chains that led to the bottom of {@link stack}, when it is a
 * guess: while an event dispatched outside any method, event or label is on it, the
 * chains of the async calls in flight then, on any store instance (ADR 16).
 * None when the stack's bottom has no origin, or the stack is empty. One makes
 * a change's cause `likely` rather than `exact`, several `ambiguous`.
 */
let origins: Call[][] = [];

/** One async call in flight: the candidate chains that started it, each ending with the call itself. */
interface InFlight {
  readonly chains: Call[][];
  /** When it started, so that calls in flight on several instances can be listed in that order. */
  readonly started: number;
}

/** How many async calls have started, numbering each in-flight call. */
let callsStarted = 0;

/** The store instances alive right now, whose calls in flight are the candidate origins of an event. */
const live = new Set<TrackedInstance>();

/** One inspected store instance, as the cause stack sees it. */
export class TrackedInstance {
  /**
   * This instance's async calls still in flight (ADR 16), in the order they
   * started. A call started under a guessed origin has one chain per candidate.
   */
  readonly inFlight = new Set<InFlight>();

  constructor(readonly id: string) {
    live.add(this);
  }

  /** The instance was destroyed: its calls still in flight are no longer an event's candidate origins. */
  destroyed(): void {
    live.delete(this);
  }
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
  const chains = chainsOf(stack);
  try {
    if (isRxMethod(method)) {
      if (args.length > 0 && (typeof args[0] === 'function' || isObservable(args[0]))) return method.apply(self, args);
      const { result, opened } = subscriptionsDuring(() => method.apply(self, args));
      untilClosed(opened, putInFlight(instance, chains));
      return result;
    }
    const result = method.apply(self, args);
    // The caller gets a promise that settles after this call leaves the
    // in-flight set, so code awaiting it doesn't count it as still running.
    // Returning that promise rather than watching the original keeps an
    // ignored rejection reported as unhandled.
    if (isPromise(result)) return result.finally(putInFlight(instance, chains)) as T;
    return result;
  } finally {
    stack.pop();
  }
}

/**
 * Runs `dispatch` as the dispatch of `event`, so that the changes its reducers
 * make synchronously have it in their chain, and so do the changes its
 * `withEventHandlers` handlers make synchronously, and the events they emit.
 *
 * An event dispatched outside any method, event or label, such as from an
 * async callback, has the async calls in flight on every live store instance
 * as its candidate origins (ADR 16): `dispatch` is given the event's cause,
 * `likely` with one, `ambiguous` with several, and the changes made while it
 * is dispatched get the same confidence, with the event's chain after each
 * candidate's. It is given none for an event with no candidate, or one
 * dispatched inside a method or another event, whose chain is known.
 */
export function dispatchTracked<T>(event: EventDispatch, dispatch: (origin: GuessedCause | undefined) => T): T {
  const outer = origins;
  let origin: GuessedCause | undefined;
  if (stack.length === 0) {
    origins = inFlightAnywhere();
    origin = guess(origins);
  }
  stack.push(event);
  try {
    return deliveriesTracked(() => dispatch(origin));
  } finally {
    stack.pop();
    origins = outer;
  }
}

/**
 * Runs `fn` with `label` on the cause stack, so that the changes it makes
 * synchronously, and the events it dispatches, have the label in their chain.
 * A promise `fn` returns is not tracked: its later work isn't labelled.
 */
export function labelTracked<T>(label: string, fn: () => T): T {
  stack.push({ label });
  try {
    return fn();
  } finally {
    stack.pop();
  }
}

/** Whether {@link deliveriesTracked} has `queueScheduler.schedule` swapped right now. */
let swapped = false;

/**
 * Runs `run` with `queueScheduler.schedule` swapped for one that runs the work
 * it is given with the cause stack set to the chain at the time it was
 * scheduled, and with its origins, and puts both back after.
 *
 * NgRx's `Dispatcher.dispatch` (checked on 22.0.1) runs the reducers at once,
 * then hands the event to `Events`, which `withEventHandlers` handlers and
 * services subscribe to, through `queueScheduler.schedule`. For a dispatch at
 * the top level that runs at once too, inside the dispatch. For one made while
 * another event is being delivered, it waits until that delivery returns, by
 * which time the event would be off the stack, and its handlers would get the
 * outer event's chain without their own (#159). A release of NgRx that stops
 * delivering on `queueScheduler` brings that back; `event-handlers.spec.ts`
 * catches it.
 *
 * Only work with no delay is wrapped: delayed work runs on a timer, after the
 * chain is over. The swap lasts for the outermost tracked dispatch, which also
 * runs every delivery it queued, since the queue empties before the first
 * `schedule` call returns, unless the dispatch was made from work already
 * running on `queueScheduler` (`observeOn(queueScheduler)`): then even the
 * outermost delivery waits until the dispatch returns. Either way the work
 * also gets back the {@link origins} of the time it was scheduled (#167).
 */
function deliveriesTracked<T>(run: () => T): T {
  if (swapped) return run();
  type Work = (this: SchedulerAction<unknown>, state?: unknown) => void;
  type Schedule = (work: Work, delay?: number, state?: unknown) => Subscription;
  const scheduler = queueScheduler as unknown as { schedule: Schedule };
  const hadOwnSchedule = Object.hasOwn(scheduler, 'schedule');
  const schedule = scheduler.schedule;
  scheduler.schedule = function (this: unknown, work, delay, state) {
    if (delay !== undefined && delay > 0) return schedule.call(this, work, delay, state);
    const chain = [...stack];
    const chainOrigins = origins;
    return schedule.call(
      this,
      function (this: SchedulerAction<unknown>, state?: unknown) {
        const outer = stack.splice(0, stack.length, ...chain);
        const outerOrigins = origins;
        origins = chainOrigins;
        try {
          work.call(this, state);
        } finally {
          stack.splice(0, stack.length, ...outer);
          origins = outerOrigins;
        }
      },
      delay,
      state,
    );
  };
  swapped = true;
  try {
    return run();
  } finally {
    swapped = false;
    if (hadOwnSchedule) scheduler.schedule = schedule;
    else delete (scheduler as { schedule?: unknown }).schedule;
  }
}

/** An event as a cause's chain and the event log show it: its type, and its payload serialized like state. */
export function toEventDispatch(event: { type: string; payload?: unknown }): EventDispatch {
  return event.payload === undefined ? { event: event.type } : { event: event.type, payload: serialize(event.payload) };
}

/** The cause of a change made right now to `instance`. */
export function currentCause(instance: TrackedInstance): Cause {
  if (stack.length > 0) return origins.length === 0 ? { confidence: 'exact', calls: [...stack] } : guess(chainsOf(stack))!;
  return guess([...instance.inFlight].flatMap((call) => call.chains)) ?? { confidence: 'unknown' };
}

/** A guessed cause with `candidates` as its chains: none without any, `likely` with one, `ambiguous` with several. */
function guess(candidates: Call[][]): GuessedCause | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return { confidence: 'likely', calls: candidates[0]! };
  return { confidence: 'ambiguous', candidates };
}

/** The chains that may have led to `calls`, the stack or part of it: `calls` after each origin, or alone without any. */
function chainsOf(calls: Call[]): Call[][] {
  return origins.length === 0 ? [[...calls]] : origins.map((origin) => [...origin, ...calls]);
}

/** The chains of the async calls in flight on every live store instance, in the order the calls started. */
function inFlightAnywhere(): Call[][] {
  return [...live]
    .flatMap((instance) => [...instance.inFlight])
    .sort((a, b) => a.started - b.started)
    .flatMap((call) => call.chains);
}

/** Puts a call with `chains` in flight on `instance`, and returns the function that ends it. */
function putInFlight(instance: TrackedInstance, chains: Call[][]): () => void {
  const call: InFlight = { chains, started: (callsStarted += 1) };
  instance.inFlight.add(call);
  return () => instance.inFlight.delete(call);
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
