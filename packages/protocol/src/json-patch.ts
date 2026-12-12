export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** An RFC 6902 operation. Only the operations `diff` produces. */
export type JsonPatchOperation =
  | { op: 'add'; path: string; value: JsonValue }
  | { op: 'replace'; path: string; value: JsonValue }
  | { op: 'remove'; path: string };

export type JsonPatch = JsonPatchOperation[];

/** The patch that turns `before` into `after`. Arrays that differ are replaced whole. */
export function diff(before: JsonValue, after: JsonValue): JsonPatch {
  const patch: JsonPatch = [];
  diffInto(before, after, '', patch);
  return patch;
}

/** Applies `patch` to a copy of `document` and returns the copy. */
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
    if (operation.op === 'remove') {
      if (Array.isArray(parent)) parent.splice(Number(key), 1);
      else delete parent[key];
    } else if (Array.isArray(parent)) {
      const index = key === '-' ? parent.length : Number(key);
      if (operation.op === 'add') parent.splice(index, 0, clone(operation.value));
      else parent[index] = clone(operation.value);
    } else {
      parent[key] = clone(operation.value);
    }
  }
  return result;
}

function diffInto(before: JsonValue, after: JsonValue, path: string, patch: JsonPatch): void {
  if (Object.is(before, after)) return;
  if (isObject(before) && isObject(after)) {
    for (const key of Object.keys(before)) {
      if (!(key in after)) patch.push({ op: 'remove', path: `${path}/${escape(key)}` });
    }
    for (const [key, value] of Object.entries(after)) {
      const childPath = `${path}/${escape(key)}`;
      if (key in before) diffInto(before[key] as JsonValue, value, childPath, patch);
      else patch.push({ op: 'add', path: childPath, value });
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after) && JSON.stringify(before) === JSON.stringify(after)) {
    return;
  }
  patch.push({ op: 'replace', path, value: after });
}

function resolve(document: JsonValue, segments: string[]): JsonValue[] | { [key: string]: JsonValue } {
  let current = document;
  for (const segment of segments) {
    const next = Array.isArray(current) ? current[Number(segment)] : isObject(current) ? current[segment] : undefined;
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

function isObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Copies a JSON value, so applying later patches never mutates earlier messages. */
function clone<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
