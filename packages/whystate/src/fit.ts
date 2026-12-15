import { omitted, type JsonValue } from '@whystate/protocol';

export const RESPONSE_CAP = 20_000;

export const ITEM_VALUE_CAP = 2_000;

const ERROR_MARGIN = 500;

export function fitError(message: string): string {
  const room = RESPONSE_CAP - ERROR_MARGIN;
  if (Buffer.byteLength(message) <= room) return message;
  const suffix = ' … (cut to fit the response cap)';
  let end = room - Buffer.byteLength(suffix);
  while (Buffer.byteLength(message.slice(0, end)) + Buffer.byteLength(suffix) > room) end -= 1;
  if (end > 0 && /[\uD800-\uDBFF]/.test(message.charAt(end - 1))) end -= 1;
  return message.slice(0, end) + suffix;
}

export function bytesOf(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json);
}

const markerBytes = (bytes: number) => bytesOf(omitted(bytes));

export class Omittable {
  readonly value: JsonValue;
  #bytes: number | undefined;

  constructor(value: JsonValue) {
    this.value = value;
  }

  get bytes(): number {
    return (this.#bytes ??= bytesOf(this.value));
  }

  toJSON(): JsonValue {
    return this.value;
  }
}

export function omittable(value: JsonValue): Omittable;
export function omittable(value: JsonValue | undefined): Omittable | undefined;
export function omittable(value: JsonValue | undefined): Omittable | undefined {
  return value === undefined ? undefined : new Omittable(value);
}

export function fitAnswer(result: unknown): JsonValue {
  const full = resolve(result, () => false);
  let total = bytesOf(full);
  if (total <= RESPONSE_CAP) return full;
  const candidates = largeValues(result);
  const left = new Set(candidates.filter((value) => value.bytes > ITEM_VALUE_CAP));
  for (const value of left) total -= value.bytes - markerBytes(value.bytes);
  for (const value of candidates.filter((value) => !left.has(value)).sort((a, b) => b.bytes - a.bytes)) {
    const saved = value.bytes - markerBytes(value.bytes);
    if (total <= RESPONSE_CAP || saved <= 0) break;
    left.add(value);
    total -= saved;
  }
  return fitValue(resolve(result, (value) => left.has(value)));
}

export function fitList<Item>(
  items: readonly Item[],
  { newest, limit }: { newest: boolean; limit: number },
  render: (item: Item) => unknown,
  frame: (items: JsonValue[]) => Record<string, unknown>,
): Record<string, unknown> {
  const budget = RESPONSE_CAP - bytesOf(frame([]));
  const taken: { rendered: unknown; capped: JsonValue }[] = [];
  let fullBytes = 0;
  let cappedBytes = 0;
  for (let index = 0; index < items.length && taken.length < limit; index += 1) {
    const rendered = render(items[newest ? items.length - 1 - index : index]!);
    const over = largeValues(rendered).filter((value) => value.bytes > ITEM_VALUE_CAP);
    const capped = resolve(rendered, (value) => over.includes(value));
    const comma = taken.length === 0 ? 0 : 1;
    const bytes = bytesOf(capped);
    if (cappedBytes + comma + bytes > budget) {
      if (taken.length === 0) return frame([fitValue(capped, budget)]);
      break;
    }
    taken.push({ rendered, capped });
    cappedBytes += comma + bytes;
    fullBytes += comma + bytes + over.reduce((sum, value) => sum + value.bytes - markerBytes(value.bytes), 0);
  }
  const fitted = taken.map(({ rendered, capped }) => (fullBytes <= budget ? resolve(rendered, () => false) : capped));
  return frame(newest ? fitted.reverse() : fitted);
}

interface Node {
  value: JsonValue;
  size: number;
  parent: Node | undefined;
  children: [string | number, Node][] | undefined;
  omitted: boolean;
}

export function fitValue(value: JsonValue, budget = RESPONSE_CAP): JsonValue {
  const nodes: Node[] = [];
  const root = nodeOf(value, undefined, nodes);
  if (root.size <= budget) return value;
  nodes.sort((a, b) => b.size - a.size);
  let total = root.size;
  for (const node of nodes) {
    const saved = node.size - markerBytes(node.size);
    if (total <= budget || saved <= 0) break;
    if (hasOmittedAncestor(node)) continue;
    node.omitted = true;
    total -= saved;
  }
  const shrunk = rebuild(root);
  return total <= budget ? shrunk : cut(shrunk, root.size, budget);
}

function nodeOf(value: JsonValue, parent: Node | undefined, nodes: Node[]): Node {
  const node: Node = { value, size: 0, parent, children: undefined, omitted: false };
  if (parent !== undefined) nodes.push(node);
  if (Array.isArray(value)) {
    node.children = value.map((item, index) => [index, nodeOf(item, node, nodes)]);
    node.size = 2 + Math.max(0, value.length - 1) + node.children.reduce((sum, [, child]) => sum + child.size, 0);
  } else if (value !== null && typeof value === 'object') {
    node.children = Object.entries(value).map(([key, item]) => [key, nodeOf(item, node, nodes)]);
    node.size =
      2 + Math.max(0, node.children.length - 1) + node.children.reduce((sum, [key, child]) => sum + bytesOf(key) + 1 + child.size, 0);
  } else {
    node.size = bytesOf(value);
  }
  return node;
}

function hasOmittedAncestor(node: Node): boolean {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) if (parent.omitted) return true;
  return false;
}

function rebuild(node: Node): JsonValue {
  if (node.omitted) return omitted(node.size);
  if (node.children === undefined) return node.value;
  if (Array.isArray(node.value)) return node.children.map(([, child]) => rebuild(child));
  const copy = Object.create(null) as Record<string, JsonValue>;
  for (const [key, child] of node.children) copy[key as string] = rebuild(child);
  return copy;
}

function cut(value: JsonValue, bytes: number, budget: number): JsonValue {
  const fits = (start: JsonValue) => bytesOf(omitted(bytes, start)) <= budget;
  if (typeof value === 'string') {
    let [low, high] = [0, value.length];
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(value.slice(0, middle))) low = middle;
      else high = middle - 1;
    }
    const end = low > 0 && /[\uD800-\uDBFF]/.test(value.charAt(low - 1)) ? low - 1 : low;
    return omitted(bytes, value.slice(0, end));
  }
  if (value === null || typeof value !== 'object') return omitted(bytes);
  const entries: [string, JsonValue][] = Array.isArray(value) ? value.map((item, index) => [String(index), item]) : Object.entries(value);
  let room = budget - bytesOf(omitted(bytes, Array.isArray(value) ? [] : {}));
  let count = 0;
  for (const [key, item] of entries) {
    const size = (count === 0 ? 0 : 1) + bytesOf(item) + (Array.isArray(value) ? 0 : bytesOf(key) + 1);
    if (size > room) break;
    room -= size;
    count += 1;
  }
  if (Array.isArray(value)) return omitted(bytes, value.slice(0, count));
  const start = Object.create(null) as Record<string, JsonValue>;
  for (const [key, item] of entries.slice(0, count)) start[key] = item;
  return omitted(bytes, start);
}

function largeValues(value: unknown, found: Omittable[] = []): Omittable[] {
  if (value instanceof Omittable) found.push(value);
  else if (Array.isArray(value)) for (const item of value) largeValues(item, found);
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) largeValues(item, found);
  return found;
}

function resolve(value: unknown, omit: (value: Omittable) => boolean): JsonValue {
  if (value instanceof Omittable) return omit(value) ? omitted(value.bytes) : value.value;
  if (Array.isArray(value)) return value.map((item) => resolve(item, omit));
  if (value === null || typeof value !== 'object') return value as JsonValue;
  const copy = Object.create(null) as Record<string, JsonValue>;
  for (const [key, item] of Object.entries(value)) if (item !== undefined) copy[key] = resolve(item, omit);
  return copy;
}
