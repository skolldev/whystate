import { serialize, type Cause, type MethodCall } from '@whystate/protocol';


/**
 * The wrapped store methods running right now, outermost first. One stack for
 * all inspected stores, so a method that calls into another store shows up as
 * a chain (`checkout > clearCart`). JavaScript runs one call at a time, so a
 * change made while it is non-empty was made by the innermost call.
 */
const stack: MethodCall[] = [];

/** Runs `method` with `args` as a call of `name` on store instance `storeId`, keeping `this`. */
export function callTracked<T>(storeId: string, name: string, method: (...args: unknown[]) => T, self: unknown, args: unknown[]): T {
  // Serialized now, so a method that mutates its arguments can't change what is recorded.
  stack.push({ storeId, method: name, args: args.map((arg) => serialize(arg)) });
  try {
    return method.apply(self, args);
  } finally {
    stack.pop();
  }
}

/** The cause of a change made right now. */
export function currentCause(): Cause {
  if (stack.length === 0) return { confidence: 'unknown' };
  return { confidence: 'exact', calls: [...stack] };
}
