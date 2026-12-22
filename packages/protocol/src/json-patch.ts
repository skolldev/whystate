export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type JsonPatchOperation =
  | { op: 'add'; path: string; value: JsonValue }
  | { op: 'replace'; path: string; value: JsonValue }
  | { op: 'remove'; path: string };

export type JsonPatch = JsonPatchOperation[];

export const ARRAY_DIFF_GUIDE =
  'An array whose elements were only added at its end or start, removed from its start or end, or both, such as by a push, an unshift or a sliding window that shifts and pushes, ' +
  'is an item per element: `remove`s first, each at the index the element had before (highest first), then `add`s, each at the index it has after (lowest first), ' +
  'so a `remove` or `add` moves the elements after it in the array. Any other array that differs is one `replace` of the whole array, as is one that kept fewer elements than were removed or added.';

export const ARRAY_DIFF_POINTER =
  "An array changed only at its ends, such as by a push or a shift, is an item per element added or removed; any other changed array is one `replace` of the whole array, as get_entry's description explains.";

export function diff(before: JsonValue, after: JsonValue): JsonPatch {
  const patch: JsonPatch = [];
  diffInto(before, after, '', patch);
  return patch;
}

export function applyPatch(document: JsonValue, patch: JsonPatch): JsonValue {
  let result = clone(document);
  for (const operation of patch) {
    const segments = parsePointer(operation.path);
    if (segments.length === 0) {
      if (operation.op === 'remove') throw new Error('Cannot remove the document root');
      result = clone(operation.value);
      continue;
    }
    const key = segments.pop() as string;
    const parent = resolve(result, segments);
    if (Array.isArray(parent)) {
      const index = arrayIndex(parent, key, operation);
      if (operation.op === 'remove') parent.splice(index, 1);
      else if (operation.op === 'add') parent.splice(index, 0, clone(operation.value));
      else parent[index] = clone(operation.value);
    } else if (operation.op !== 'add' && !Object.hasOwn(parent, key)) {
      throw new Error(`Path ${operation.path} does not exist`);
    } else if (operation.op === 'remove') {
      delete parent[key];
    } else {
      Object.defineProperty(parent, key, { value: clone(operation.value), enumerable: true, writable: true, configurable: true });
    }
  }
  return result;
}

function diffInto(before: JsonValue, after: JsonValue, path: string, patch: JsonPatch): void {
  if (Object.is(before, after)) return;
  if (isObject(before) && isObject(after)) {
    for (const key of Object.keys(before)) {
      if (!Object.hasOwn(after, key)) patch.push({ op: 'remove', path: `${path}/${escape(key)}` });
    }
    for (const [key, value] of Object.entries(after)) {
      const childPath = `${path}/${escape(key)}`;
      if (Object.hasOwn(before, key)) diffInto(before[key] as JsonValue, value, childPath, patch);
      else patch.push({ op: 'add', path: childPath, value });
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    diffArray(before, after, path, patch);
    return;
  }
  patch.push({ op: 'replace', path, value: after });
}

function diffArray(before: JsonValue[], after: JsonValue[], path: string, patch: JsonPatch): void {
  const numbers = new Map<string, number>();
  const number = (value: JsonValue) => {
    const text = JSON.stringify(value);
    let known = numbers.get(text);
    if (known === undefined) numbers.set(text, (known = numbers.size));
    return known;
  };
  const old = before.map(number);
  const next = after.map(number);
  if (old.length === next.length && old.every((value, index) => value === next[index])) return;

  const tail = overlap(old, next);
  const head = overlap(next, old);
  const kept = Math.max(tail, head);
  const removed = before.length - kept;
  if (kept === 0 || removed > kept || after.length - kept > kept) {
    patch.push({ op: 'replace', path, value: after });
    return;
  }
  if (tail >= head) {
    for (let index = removed - 1; index >= 0; index -= 1) patch.push({ op: 'remove', path: `${path}/${index}` });
    for (let index = kept; index < after.length; index += 1) patch.push({ op: 'add', path: `${path}/${index}`, value: after[index]! });
  } else {
    for (let index = before.length - 1; index >= kept; index -= 1) patch.push({ op: 'remove', path: `${path}/${index}` });
    for (let index = 0; index < after.length - kept; index += 1) patch.push({ op: 'add', path: `${path}/${index}`, value: after[index]! });
  }
}

function overlap(first: number[], second: number[]): number {
  if (second.length === 0) return 0;
  const failure = new Array<number>(second.length).fill(0);
  for (let index = 1, length = 0; index < second.length; index += 1) {
    while (length > 0 && second[index] !== second[length]) length = failure[length - 1]!;
    if (second[index] === second[length]) length += 1;
    failure[index] = length;
  }
  let matched = 0;
  for (const value of first) {
    while (matched > 0 && (matched === second.length || value !== second[matched])) matched = failure[matched - 1]!;
    if (value === second[matched]) matched += 1;
  }
  return matched;
}

const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/;

function arrayIndex(array: JsonValue[], key: string, operation: JsonPatchOperation): number {
  const isAdd = operation.op === 'add';
  if (isAdd && key === '-') return array.length;
  if (!ARRAY_INDEX.test(key)) throw new Error(`Path ${operation.path} does not end in an array index`);
  const index = Number(key);
  if (index > (isAdd ? array.length : array.length - 1)) {
    throw new Error(`Path ${operation.path} is past the end of an array of ${array.length} elements`);
  }
  return index;
}

function resolve(document: JsonValue, segments: string[]): JsonValue[] | { [key: string]: JsonValue } {
  let current = document;
  for (const segment of segments) {
    const next = child(current, segment);
    if (next === undefined) throw new Error(`Path /${segments.join('/')} does not exist`);
    current = next;
  }
  if (current === null || typeof current !== 'object') {
    throw new Error(`Path /${segments.join('/')} is not a container`);
  }
  return current;
}

export function parsePointer(pointer: string): string[] {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function escape(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1');
}

function child(value: JsonValue, segment: string): JsonValue | undefined {
  if (Array.isArray(value)) {
    return ARRAY_INDEX.test(segment) && Number(segment) < value.length ? value[Number(segment)] : undefined;
  }
  return isObject(value) && Object.hasOwn(value, segment) ? value[segment] : undefined;
}

function isObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
