import { serialize, type Cause, type JsonValue, type MethodCall } from '@whystate/protocol';

/** A wrapped method call in progress. Its arguments are serialized only once a change needs them. */
interface Frame {
  storeId: string;
  method: string;
  args: unknown[];
  serialized: JsonValue[] | undefined;
}

/**
 * The wrapped store methods running right now, outermost first. One stack for
 * all inspected stores, so a method that calls into another store shows up as
 * a chain (`checkout > clearCart`). JavaScript runs one call at a time, so a
 * change made while it is non-empty was made by the innermost call.
 */
const stack: Frame[] = [];

/** Runs `method` with `args` as a call of `name` on store instance `storeId`, keeping `this`. */
export function callTracked<T>(storeId: string, name: string, method: (...args: unknown[]) => T, self: unknown, args: unknown[]): T {
  stack.push({ storeId, method: name, args, serialized: undefined });
  try {
    return method.apply(self, args);
  } finally {
    stack.pop();
  }
}

/** The cause of a change made right now. */
export function currentCause(): Cause {
  if (stack.length === 0) return { confidence: 'unknown' };
  return { confidence: 'exact', calls: stack.map(toCall) };
}

function toCall(frame: Frame): MethodCall {
  frame.serialized ??= frame.args.map((arg) => serialize(arg));
  return { storeId: frame.storeId, method: frame.method, args: frame.serialized };
}
