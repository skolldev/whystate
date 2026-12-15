import type { JsonValue } from './json-patch.ts';
import { formatStatePath, parseStatePath } from './state-path.ts';

export interface SerializeOptions {
  exclude?: readonly string[];
}

export function serialize(value: unknown, options: SerializeOptions = {}): JsonValue {
  try {
    return new Walk((options.exclude ?? []).map(parseStatePath)).toJson(value);
  } catch (error) {
    return unserializable(error);
  }
}

export const TAGGED_VALUES_GUIDE =
  'Values JSON cannot hold are tagged: `{ $type: "Date", value }` (an ISO time or "Invalid Date"), `{ $type: "Map", entries: [[key, value]] }`, ' +
  '`{ $type: "Set", values }`, `{ $type: "Number", value: "NaN" }` (also "Infinity" and "-Infinity"), `{ $type: "BigInt", value }` and ' +
  '`{ $type: "Symbol", description }`. Class instances carry `$class`, the class name, next to their fields; an Error also has `name` and `message`. ' +
  'These are markers for what was not recorded: `{ $type: "Function", name }`, `{ $type: "Circular", path }` (the path of the enclosing value it refers back to, "" for the root), ' +
  '`{ $type: "Excluded" }` (left out by the store\'s `exclude` option) and `{ $type: "Unserializable", reason }` (reading it threw). ' +
  '`{ $type: "Omitted", bytes }` marks a value left out of this answer for size: get_state with its path, and with the entry id as `at` for one in a list or diff item, returns it, or more of it; a payload or arguments left out cannot be fetched. ' +
  'with `start`, it is a value too long to show whole, and `start` its beginning.';

export type Omitted = { $type: 'Omitted'; bytes: number } | { $type: 'Omitted'; bytes: number; start: JsonValue };

export function omitted(bytes: number, start?: JsonValue): Omitted {
  return start === undefined ? { $type: 'Omitted', bytes } : { $type: 'Omitted', bytes, start };
}

export function holdsOmitted(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsOmitted);
  if (value === null || typeof value !== 'object') return false;
  return (value as { $type?: unknown }).$type === 'Omitted' || Object.values(value).some(holdsOmitted);
}

export const TAGGED_VALUES_POINTER =
  "Values JSON cannot hold, such as a Date, a Map or NaN, are tagged as get_state's description explains.";

class Walk {
  readonly #path: (string | number)[] = [];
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

    const result = Object.create(null) as { [key: string]: JsonValue };
    const prototype = Object.getPrototypeOf(object) as object | null;
    if (prototype !== null && prototype !== Object.prototype) result['$class'] = className(prototype);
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
      if (item !== undefined) result[key] = this.#child(item, key);
    }
    return result;
  }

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

function className(prototype: object): string {
  const constructor: unknown = (prototype as { constructor?: unknown }).constructor;
  return typeof constructor === 'function' && constructor.name !== '' ? constructor.name : '(anonymous)';
}
