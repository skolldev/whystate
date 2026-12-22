import { Observable, isObservable, queueScheduler, type SchedulerAction, type Subscription } from 'rxjs';
import { serialize, type Call, type Cause, type EventDispatch, type GuessedCause } from '@whystate/protocol';

const stack: Call[] = [];

let origins: Call[][] = [];

interface InFlight {
  readonly chains: Call[][];
  readonly started: number;
}

let callsStarted = 0;

let lastCandidate = Infinity;

const live = new Set<TrackedInstance>();

export class TrackedInstance {
  readonly inFlight = new Set<InFlight>();

  constructor(readonly id: string) {
    live.add(this);
  }

  destroyed(): void {
    live.delete(this);
  }
}

export function callTracked<T>(instance: TrackedInstance, name: string, method: (...args: unknown[]) => T, self: unknown, args: unknown[]): T {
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
    if (isPromise(result)) return result.finally(putInFlight(instance, chains)) as T;
    return result;
  } finally {
    stack.pop();
  }
}

export function dispatchTracked<T>(event: EventDispatch, dispatch: (origin: GuessedCause | undefined) => T): T {
  const outer = origins;
  let origin: GuessedCause | undefined;
  if (onlyLabelled()) {
    origins = chainsInFlight(live);
    if (origins.length > 0) origin = guess(chainsOf(stack));
  }
  stack.push(event);
  try {
    return deliveriesTracked(() => dispatch(origin));
  } finally {
    stack.pop();
    origins = outer;
  }
}

export function labelTracked<T>(label: string, fn: () => T): T {
  const outer = lastCandidate;
  if (stack.length === 0) lastCandidate = callsStarted;
  stack.push({ label });
  try {
    return fn();
  } finally {
    stack.pop();
    lastCandidate = outer;
  }
}

let swapped = false;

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

export function toEventDispatch(event: { type: string; payload?: unknown }): EventDispatch {
  return event.payload === undefined ? { event: event.type } : { event: event.type, payload: serialize(event.payload) };
}

export function currentCause(instance: TrackedInstance): Cause {
  const candidates = onlyLabelled() ? chainsInFlight([instance]) : origins;
  if (candidates.length > 0) return guess(candidates.map((chain) => [...chain, ...stack]))!;
  return stack.length > 0 ? { confidence: 'exact', calls: [...stack] } : { confidence: 'unknown' };
}

function guess(candidates: Call[][]): GuessedCause | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return { confidence: 'likely', calls: candidates[0]! };
  return { confidence: 'ambiguous', candidates };
}

function chainsOf(calls: Call[]): Call[][] {
  return origins.length === 0 ? [[...calls]] : origins.map((origin) => [...origin, ...calls]);
}

function onlyLabelled(): boolean {
  return stack.every((call) => 'label' in call);
}

function chainsInFlight(instances: Iterable<TrackedInstance>): Call[][] {
  return [...instances]
    .flatMap((instance) => [...instance.inFlight])
    .filter((call) => call.started <= lastCandidate)
    .sort((a, b) => a.started - b.started)
    .flatMap((call) => call.chains);
}

function putInFlight(instance: TrackedInstance, chains: Call[][]): () => void {
  const call: InFlight = { chains, started: (callsStarted += 1) };
  instance.inFlight.add(call);
  return () => instance.inFlight.delete(call);
}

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
