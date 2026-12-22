import { Observable, isObservable, queueScheduler, type SchedulerAction, type Subscription } from 'rxjs';
import { serialize, type Call, type Cause, type EventDispatch, type GuessedCause } from '@whystate/protocol';

const stack: Call[] = [];

let origins: Call[][] = [];

interface InFlight {
  readonly instance: TrackedInstance;
  readonly chains: Call[][];
  readonly started: number;
}

let callsStarted = 0;

let inFlightAtLabel: InFlight[] | undefined;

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
  stack.push({ kind: 'method', storeId: instance.id, method: name, args: args.map((arg) => serialize(arg)) });
  const chains = chainsOf(stack, origins);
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
  if (outsideMethodsAndEvents()) {
    origins = (inFlightAtLabel ?? inFlightAnywhere()).flatMap((call) => call.chains);
    if (origins.length > 0) origin = guess(chainsOf(stack, origins));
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
  const outer = inFlightAtLabel;
  if (stack.length === 0) inFlightAtLabel = inFlightAnywhere();
  stack.push({ kind: 'label', label });
  try {
    return fn();
  } finally {
    stack.pop();
    inFlightAtLabel = outer;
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
  return { kind: 'event', event: event.type, ...(event.payload === undefined ? {} : { payload: serialize(event.payload) }) };
}

export function currentCause(instance: TrackedInstance): Cause {
  const candidates = outsideMethodsAndEvents() ? chainsInFlightOn(instance) : origins;
  if (candidates.length > 0) return guess(chainsOf(stack, candidates))!;
  return stack.length > 0 ? { confidence: 'exact', calls: [...stack] } : { confidence: 'unknown' };
}

function guess(candidates: Call[][]): GuessedCause | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return { confidence: 'likely', calls: candidates[0]! };
  return { confidence: 'ambiguous', candidates };
}

function chainsOf(calls: Call[], candidates: Call[][]): Call[][] {
  return candidates.length === 0 ? [[...calls]] : candidates.map((chain) => [...chain, ...calls]);
}

function outsideMethodsAndEvents(): boolean {
  return !stack.some(isMethodOrEvent);
}

function isMethodOrEvent(call: Call): boolean {
  switch (call.kind) {
    case 'method':
    case 'event':
      return true;
    case 'label':
      return false;
  }
}

function chainsInFlightOn(instance: TrackedInstance): Call[][] {
  const calls = inFlightAtLabel?.filter((call) => call.instance === instance) ?? [...instance.inFlight];
  return calls.flatMap((call) => call.chains);
}

function inFlightAnywhere(): InFlight[] {
  return [...live].flatMap((instance) => [...instance.inFlight]).sort((a, b) => a.started - b.started);
}

function putInFlight(instance: TrackedInstance, chains: Call[][]): () => void {
  const call: InFlight = { instance, chains, started: (callsStarted += 1) };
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
