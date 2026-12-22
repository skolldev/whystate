import type { JsonValue } from './json-patch.ts';
import { formatStatePath, parseStatePathSegments, type StatePathSegment } from './state-path.ts';

export interface SerializeOptions {
  exclude?: readonly string[];
}

export function serialize(value: unknown, options: SerializeOptions = {}): JsonValue {
  try {
    return new Walk((options.exclude ?? []).map(parseStatePathSegments)).toJson(value);
  } catch (error) {
    return unserializable(error);
  }
}

export type Omitted = { $type: 'Omitted'; bytes: number } | { $type: 'Omitted'; bytes: number; start: JsonValue };

export function omitted(bytes: number, start?: JsonValue): Omitted {
  return start === undefined ? { $type: 'Omitted', bytes } : { $type: 'Omitted', bytes, start };
}

export function holdsOmitted(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsOmitted);
  if (value === null || typeof value !== 'object') return false;
  return (value as { $type?: unknown }).$type === 'Omitted' || Object.values(value).some(holdsOmitted);
}

export function tagExamples(): { date: string; nan: string; omitted: string } {
  return {
    date: JSON.stringify(serialize(new Date('2026-01-01T00:00:00.000Z'))),
    nan: JSON.stringify(serialize(Number.NaN)),
    omitted: JSON.stringify(omitted(48_211)),
  };
}

class Walk {
  readonly #path: (string | number)[] = [];
  readonly #ancestors: { object: object; pathLength: number }[] = [];
  readonly #exclude: StatePathSegment[][];

  constructor(exclude: StatePathSegment[][]) {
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
        pattern.every(({ key, quoted }, index) => (key === '*' && !quoted) || key === String(this.#path[index])),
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
