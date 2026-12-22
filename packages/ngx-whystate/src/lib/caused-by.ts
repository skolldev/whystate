import { labelTracked } from './cause-stack';

/**
 * Runs `fn` and returns its result, with `label` as the cause of what it does:
 * every change made synchronously while it runs, in any store with
 * `withWhyState()`, and every NgRx event it dispatches, has `label` as a link
 * in its cause's chain. Use it for writes no store method call explains, such
 * as a timer, a DOM listener, or a `signalMethod` bound to a signal:
 *
 * ```ts
 * interval(250).subscribe(() => causedBy('telemetry sampler', () => fleet.applyTelemetry(sample())));
 * // exact, chain: telemetry sampler > fleet.applyTelemetry
 * ```
 *
 * It nests like a method call: inside a method it comes after the method
 * (`fleet.steer > autopilot`), and a method called inside it comes after it.
 *
 * Those causes are `exact`, except in a store method's async work, such as an
 * `rxMethod` callback. There a `patchState` made directly inside it is still
 * put down to that store's calls in flight, and an event dispatched directly
 * inside it to those of any store: `likely` with one, `ambiguous` with several,
 * with the label after them (`fleet.refuel > Api`). A timer or listener that
 * runs while such a call is in flight can't be told apart, and gets the same.
 *
 * It covers synchronous work only. A promise `fn` returns is not tracked, so
 * changes made after an `await` inside `fn`, or after a timer it starts, are
 * not labelled. An async store method called inside it is tracked as usual,
 * with the label in its chain, so its later changes are `likely`,
 * `telemetry sampler > fleet.load`. Outside dev mode it only calls `fn`.
 */
export function causedBy<T>(label: string, fn: () => T): T {
  if (typeof ngDevMode === 'undefined' || ngDevMode) return labelTracked(label, fn);
  return fn();
}
