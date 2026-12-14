export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** An RFC 6902 operation. Only the operations `diff` produces. */
export type JsonPatchOperation =
  | { op: 'add'; path: string; value: JsonValue }
  | { op: 'replace'; path: string; value: JsonValue }
  | { op: 'remove'; path: string };

export type JsonPatch = JsonPatchOperation[];

/**
 * How a diff shows a changed array, as {@link diff} makes it. get_change's MCP
 * tool description includes it, and the other tools that return diffs point
 * there, so it is in tools/list once. Keep it in step with `diffArray`.
 */
export const ARRAY_DIFF_GUIDE =
  'An array whose elements were only added at its end or start, removed from its start or end, or both, such as by a push, an unshift or a sliding window that shifts and pushes, ' +
  'is an item per element: `remove`s first, each at the index the element had before (highest first), then `add`s, each at the index it has after (lowest first), ' +
  'so a `remove` or `add` moves the elements after it in the array. Any other array that differs is one `replace` of the whole array, as is one that kept fewer elements than were removed or added.';

/**
 * What the MCP tools that return diffs, other than get_change, say about a
 * changed array: they point to ARRAY_DIFF_GUIDE in get_change's description.
 */
export const ARRAY_DIFF_POINTER =
  "An array changed only at its ends, such as by a push or a shift, is an item per element added or removed; any other changed array is one `replace` of the whole array, as get_change's description explains.";

/**
 * The patch that turns `before` into `after`. An array whose elements were
 * only removed from one end and added at the other, or added and removed at
 * the same end, as an append, a prepend or a sliding window does, gets an
 * operation per element removed or added (see {@link diffArray}); any other
 * array that differs is replaced whole.
 */
export function diff(before: JsonValue, after: JsonValue): JsonPatch {
  const patch: JsonPatch = [];
  diffInto(before, after, '', patch);
  return patch;
}

/**
 * Applies `patch` to a copy of `document` and returns the copy. Every key is
 * an own property, `__proto__` included: nothing is read from or written to
 * a prototype.
 */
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
    } else if (operation.op === 'remove') {
      if (Object.hasOwn(parent, key)) delete parent[key];
    } else {
      // Assigning `__proto__` would call the prototype setter instead.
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

/**
 * Diffs two arrays. When the elements `before` and `after` share form one
 * run that starts `after` and ends `before` (elements removed from the start
 * and added at the end: a push, a shift, a sliding window), or ends `after`
 * and starts `before` (added at the start and removed from the end: an
 * unshift, a pop, a newest-first list with a cap), it removes and adds the
 * elements outside that run. Elements compare by their JSON text.
 *
 * Removes come first, highest index first, so each names the index the
 * element had before the change and nothing it removes shifts the next one;
 * adds follow, lowest index first, each at the index the element has after
 * it. So an operation that removes or adds an element moves every element
 * after it in the array to another index.
 *
 * The array is replaced whole instead when it shares no run, or when the run
 * is shorter than what is removed or what is added: one replace is then about
 * as small, and lists one path rather than one per element.
 * Linear in the arrays' sizes: no search for the longest common subsequence.
 */
function diffArray(before: JsonValue[], after: JsonValue[], path: string, patch: JsonPatch): void {
  // Equal elements get equal numbers, so the overlaps below compare numbers.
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

  // A run that ends `before` and starts `after`, or that ends `after` and starts `before`.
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

/**
 * The length of the longest run that ends `first` and starts `second`, found
 * with the Knuth-Morris-Pratt failure function of `second`, in linear time.
 */
function overlap(first: number[], second: number[]): number {
  if (second.length === 0) return 0;
  // failure[i]: the length of the longest proper prefix of second[0..i] that is also a suffix of it.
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

/** An array index as JSON pointers write it: a whole number without leading zeros. */
const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/;

/**
 * The index `key` names in `array` for `operation`, as RFC 6902 allows it:
 * an index of an element, or, for an `add`, also the array's length or `-`,
 * its end. Throws for any other key, so a patch that names an element that
 * is not there is refused rather than applied at another index.
 */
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

/** Splits a JSON pointer such as `/items/0/name` into `['items', '0', 'name']`. */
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

/**
 * The item of an array at index `segment`, or the own property `segment` of
 * an object; `undefined` if there is none, an inherited key included.
 */
function child(value: JsonValue, segment: string): JsonValue | undefined {
  if (Array.isArray(value)) {
    return ARRAY_INDEX.test(segment) && Number(segment) < value.length ? value[Number(segment)] : undefined;
  }
  return isObject(value) && Object.hasOwn(value, segment) ? value[segment] : undefined;
}

function isObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Copies a JSON value, so applying later patches never mutates earlier
 * messages. `JSON.parse` makes every key an own property, `__proto__` too.
 */
function clone<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
