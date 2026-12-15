import type { JsonValue } from './json-patch.ts';
import { formatStatePath, parseStatePath } from './state-path.ts';

export interface SerializeOptions {
  /**
   * Paths left out, each replaced by `{ $type: 'Excluded' }`. Written as in
   * `get_state` (`cache`, `items[0].blob`); `*` matches any key or index
   * (`items[*].blob`). Paths follow the serialized shape, so a `Map`'s values
   * are at `entries[*][1]`.
   */
  exclude?: readonly string[];
}

/**
 * Turns app state (or method arguments) into JSON for the wire, keeping what
 * JSON can't express (ADR 7):
 *
 * - `Date`, `Map`, `Set`, `BigInt`, symbols and non-finite numbers become
 *   tagged values such as `{ $type: 'Date', value: '2026-12-12T10:00:00.000Z' }`.
 * - Class instances keep their class name as `$class`, next to their fields.
 * - Functions become `{ $type: 'Function', name }`, and a reference back to an
 *   enclosing value becomes `{ $type: 'Circular', path }`, where `path` is
 *   where that value sits (`''` for the root).
 *
 * Never throws: a value that can't be read becomes an `Unserializable` marker.
 */
export function serialize(value: unknown, options: SerializeOptions = {}): JsonValue {
  try {
    return new Walk((options.exclude ?? []).map(parseStatePath)).toJson(value);
  } catch (error) {
    return unserializable(error);
  }
}

/**
 * Tells an agent how to read what `serialize` produces: every `$type` it emits,
 * and `$class`. get_state's MCP tool description includes it, and the other
 * tools that return serialized values point there, so it is in tools/list once.
 * Keep it in step with `Walk` below.
 */
export const TAGGED_VALUES_GUIDE =
  'Values JSON cannot hold are tagged: `{ $type: "Date", value }` (an ISO time or "Invalid Date"), `{ $type: "Map", entries: [[key, value]] }`, ' +
  '`{ $type: "Set", values }`, `{ $type: "Number", value: "NaN" }` (also "Infinity" and "-Infinity"), `{ $type: "BigInt", value }` and ' +
  '`{ $type: "Symbol", description }`. Class instances carry `$class`, the class name, next to their fields; an Error also has `name` and `message`. ' +
  'These are markers for what was not recorded: `{ $type: "Function", name }`, `{ $type: "Circular", path }` (the path of the enclosing value it refers back to, "" for the root), ' +
  '`{ $type: "Excluded" }` (left out by the store\'s `exclude` option) and `{ $type: "Unserializable", reason }` (reading it threw). ' +
  '`{ $type: "Omitted", bytes }` marks a value left out of this answer for size: get_state with its path, and with the entry id as `at` for one in a list or diff item, returns it, or more of it; a payload or arguments left out cannot be fetched. ' +
  'with `start`, it is a value too long to show whole, and `start` its beginning.';

/**
 * A value whystate left out of a tool's answer to keep it within the response
 * cap, `bytes` its size as compact JSON. With `start`, the value asked for was
 * cut: `start` holds its beginning, a prefix of a string or the first items
 * of an array or the first keys of an object. Made only when answering:
 * never stored in a log or written to an export.
 */
export type Omitted = { $type: 'Omitted'; bytes: number } | { $type: 'Omitted'; bytes: number; start: JsonValue };

/** The marker for a value of `bytes` bytes left out of an answer, with the `start` of a value cut. */
export function omitted(bytes: number, start?: JsonValue): Omitted {
  return start === undefined ? { $type: 'Omitted', bytes } : { $type: 'Omitted', bytes, start };
}

/** Whether `value` holds an `Omitted` marker, at its root or anywhere inside it. */
export function holdsOmitted(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsOmitted);
  if (value === null || typeof value !== 'object') return false;
  return (value as { $type?: unknown }).$type === 'Omitted' || Object.values(value).some(holdsOmitted);
}

/**
 * What the MCP tools that return serialized values, other than get_state, say
 * about tags: they point to TAGGED_VALUES_GUIDE in get_state's description.
 */
export const TAGGED_VALUES_POINTER =
  "Values JSON cannot hold, such as a Date, a Map or NaN, are tagged as get_state's description explains.";

class Walk {
  /** Where the value being serialized sits, as keys and indexes from the root. */
  readonly #path: (string | number)[] = [];
  /**
   * The objects enclosing it, root first, with the length of `#path` at each.
   * A reference to one of them is circular. Values reached twice by different
   * routes aren't.
   */
  readonly #ancestors: { object: object; pathLength: number }[] = [];
  readonly #exclude: string[][];

  constructor(exclude: string[][]) {
    this.#exclude = exclude;
  }

  toJson(value: unknown): JsonValue {
    switch (typeof value) {
      case 'undefined':
        return null;
      case 'boolean':
      case 'string':
        return value;
      case 'number':
        // `-0` is `0` in JSON; keeping it would log a change from `0` that shows as none.
        return Number.isFinite(value) ? value || 0 : { $type: 'Number', value: String(value) };
      case 'bigint':
        return { $type: 'BigInt', value: value.toString() };
      case 'symbol':
        return { $type: 'Symbol', description: value.description ?? null };
      case 'function':
        return { $type: 'Function', name: value.name || '(anonymous)' };
    }
    if (value === null) return null;

    const object = value as object;
    const ancestor = this.#ancestors.find((enclosing) => enclosing.object === object);
    if (ancestor) return { $type: 'Circular', path: formatStatePath(this.#path.slice(0, ancestor.pathLength)) };

    this.#ancestors.push({ object, pathLength: this.#path.length });
    try {
      return this.#objectToJson(object);
    } finally {
      this.#ancestors.pop();
    }
  }

  #objectToJson(object: object): JsonValue {
    if (object instanceof Date) {
      return { $type: 'Date', value: Number.isNaN(object.getTime()) ? 'Invalid Date' : object.toISOString() };
    }
    if (object instanceof Map) {
      return {
        $type: 'Map',
        entries: [...object].map(([key, item], index) => [
          this.#child(key, 'entries', index, 0),
          this.#child(item, 'entries', index, 1),
        ]),
      };
    }
    if (object instanceof Set) return { $type: 'Set', values: [...object].map((item, index) => this.#child(item, 'values', index)) };
    if (Array.isArray(object)) return object.map((item: unknown, index) => this.#child(item, index));

    // No prototype, so an own `__proto__` key is kept like any other.
    const result = Object.create(null) as { [key: string]: JsonValue };
    const prototype = Object.getPrototypeOf(object) as object | null;
    if (prototype !== null && prototype !== Object.prototype) result['$class'] = className(prototype);
    // An error's name and message aren't own enumerable fields.
    if (object instanceof Error) {
      result['name'] = this.#child(object.name, 'name');
      result['message'] = this.#child(object.message, 'message');
    }
    for (const key of Object.keys(object)) {
      let item: unknown;
      try {
        item = (object as Record<string, unknown>)[key];
      } catch (error) {
        result[key] = unserializable(error);
        continue;
      }
      // Like JSON, an `undefined` field is left out.
      if (item !== undefined) result[key] = this.#child(item, key);
    }
    return result;
  }

  /** Serializes a value found at `keys` below the current one. A failure stays local to it. */
  #child(value: unknown, ...keys: (string | number)[]): JsonValue {
    this.#path.push(...keys);
    try {
      return this.#isExcluded() ? { $type: 'Excluded' } : this.toJson(value);
    } catch (error) {
      return unserializable(error);
    } finally {
      this.#path.length -= keys.length;
    }
  }

  #isExcluded(): boolean {
    return this.#exclude.some(
      (pattern) =>
        pattern.length === this.#path.length &&
        pattern.every((segment, index) => segment === '*' || segment === String(this.#path[index])),
    );
  }
}

function unserializable(error: unknown): JsonValue {
  return { $type: 'Unserializable', reason: error instanceof Error ? error.message : String(error) };
}

/** The name of the class an instance was made from, or `(anonymous)`. */
function className(prototype: object): string {
  const constructor: unknown = (prototype as { constructor?: unknown }).constructor;
  return typeof constructor === 'function' && constructor.name !== '' ? constructor.name : '(anonymous)';
}
