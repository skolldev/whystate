import { labelTracked } from './cause-stack';

/**
 * Runs `fn` and returns its result, with `label` as the cause of what it does:
 * every change made synchronously while it runs, in any store with
 * `withWhyState()`, and every NgRx event it dispatches, has `label` as a link
 * in its cause's chain, and is `exact`. Use it for writes no store method call
 * explains, such as a timer, a DOM listener, or a `signalMethod` bound to a
 * signal:
 *
 * ```ts
 * interval(250).subscribe(() => causedBy('telemetry sampler', () => fleet.applyTelemetry(sample())));
 * // chain: telemetry sampler > applyTelemetry
 * ```
 *
 * It nests like a method call: inside a method it comes after the method
 * (`fleet.steer > autopilot`), and a method called inside it comes after it.
 *
 * It covers synchronous work only. A promise `fn` returns is not tracked, so
 * changes made after an `await` inside `fn`, or after a timer it starts, are
 * not labelled. An async store method called inside it is tracked as usual,
 * with the label in its chain, so its later changes are `likely`,
 * `telemetry sampler > load`. Outside dev mode it only calls `fn`.
 */
export function causedBy<T>(label: string, fn: () => T): T {
  // The work sits inside the check, so production bundles drop it (see provideWhyState).
  if (typeof ngDevMode === 'undefined' || ngDevMode) return labelTracked(label, fn);
  return fn();
}
