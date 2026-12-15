import { omitted, type JsonValue } from '@whystate/protocol';

/**
 * The most bytes of compact JSON one tool response holds (ADR 30). The notice
 * saying which session answered is not part of it. Raised only by a person's
 * decision, named in a ticket.
 */
export const RESPONSE_CAP = 20_000;

/**
 * Over this many bytes, a value in a list item (a history item's value, a diff
 * item's `before` and `after`, an event's payload, a call's arguments) is the
 * first thing left out of a response that doesn't fit, before any item is.
 */
export const ITEM_VALUE_CAP = 2_000;

/** Room left in an error's text for what a front end adds around it, such as the tool's name. */
const ERROR_MARGIN = 500;

/**
 * An error message within the cap: one that names a long input the agent
 * passed, such as a path, is cut, and says so.
 */
export function fitError(message: string): string {
  const room = RESPONSE_CAP - ERROR_MARGIN;
  if (Buffer.byteLength(message) <= room) return message;
  const suffix = ' … (cut to fit the response cap)';
  let end = room - Buffer.byteLength(suffix);
  while (Buffer.byteLength(message.slice(0, end)) + Buffer.byteLength(suffix) > room) end -= 1;
  // Never end on half of a surrogate pair.
  if (end > 0 && /[\uD800-\uDBFF]/.test(message.charAt(end - 1))) end -= 1;
  return message.slice(0, end) + suffix;
}

/** A value's size as compact JSON, in bytes: what the cap and an `Omitted` marker count. */
export function bytesOf(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json);
}

/** The size of the marker for a value of `bytes` bytes. */
const markerBytes = (bytes: number) => bytesOf(omitted(bytes));

/**
 * A value in a result that may be replaced by an `Omitted` marker when the
 * result doesn't fit: a list item's value, a diff item's `before` or `after`,
 * a payload, a call's arguments. Serializes as the value itself.
 */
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

/** `value` as a {@link Omittable} value, or `undefined` if there is none. */
export function omittable(value: JsonValue): Omittable;
export function omittable(value: JsonValue | undefined): Omittable | undefined;
export function omittable(value: JsonValue | undefined): Omittable | undefined {
  return value === undefined ? undefined : new Omittable(value);
}

/**
 * A tool's result within the cap. It is sent as it is if it fits. If not, its
 * omittable values over {@link ITEM_VALUE_CAP} become markers, then the others,
 * largest first, until it fits; then, if it still doesn't, the largest values
 * anywhere in it, as {@link fitValue} replaces them.
 */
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

/**
 * A list result within the cap: `frame(items)` for as many of `items` (in log
 * order) as fit, at most `limit`, the newest of them if `newest`, else the
 * oldest. Items are rendered one at a time, so a large `limit` costs only what
 * fits. Their omittable values over {@link ITEM_VALUE_CAP} become markers if the
 * items taken don't fit whole, before any item is left out.
 */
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
      // An item too large even with its values left out is shown on its own, its largest values replaced until it fits.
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

/** A node of a value being fitted, with its size as compact JSON. */
interface Node {
  value: JsonValue;
  size: number;
  parent: Node | undefined;
  /** Its key in its parent: an object key or an array index. */
  children: [string | number, Node][] | undefined;
  omitted: boolean;
}

/**
 * `value` within `budget` bytes. The largest values inside it become
 * `Omitted` markers until it fits, never `value` itself, so asking for the
 * path of a marker shows more than the marker. If no value inside it is worth
 * replacing, as with a long string or an array of many small items, it is cut:
 * a marker of its size whose `start` holds as much of its beginning as fits.
 */
export function fitValue(value: JsonValue, budget = RESPONSE_CAP): JsonValue {
  const nodes: Node[] = [];
  const root = nodeOf(value, undefined, nodes);
  if (root.size <= budget) return value;
  // Largest first. A node's descendants are smaller than it, so they come after it and are skipped once it is replaced.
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

/** The value of a node with the nodes marked omitted replaced by markers. */
function rebuild(node: Node): JsonValue {
  if (node.omitted) return omitted(node.size);
  if (node.children === undefined) return node.value;
  if (Array.isArray(node.value)) return node.children.map(([, child]) => rebuild(child));
  // No prototype, so a `__proto__` key is an own key like any other (see CODING_STANDARDS.md).
  const copy = Object.create(null) as Record<string, JsonValue>;
  for (const [key, child] of node.children) copy[key as string] = rebuild(child);
  return copy;
}

/** A marker of `bytes`, the size of the value cut, with as much of the start of `value` as fits in `budget`. */
function cut(value: JsonValue, bytes: number, budget: number): JsonValue {
  const fits = (start: JsonValue) => bytesOf(omitted(bytes, start)) <= budget;
  if (typeof value === 'string') {
    let [low, high] = [0, value.length];
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(value.slice(0, middle))) low = middle;
      else high = middle - 1;
    }
    // Never end on half of a surrogate pair.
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

/** The {@link Omittable} values in a result, not looking inside them. */
function largeValues(value: unknown, found: Omittable[] = []): Omittable[] {
  if (value instanceof Omittable) found.push(value);
  else if (Array.isArray(value)) for (const item of value) largeValues(item, found);
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) largeValues(item, found);
  return found;
}

/**
 * A result as JSON: each {@link Omittable} value as itself, or as a marker if
 * `omit` says so. Fields that are `undefined` are left out, as JSON leaves them.
 */
function resolve(value: unknown, omit: (value: Omittable) => boolean): JsonValue {
  if (value instanceof Omittable) return omit(value) ? omitted(value.bytes) : value.value;
  if (Array.isArray(value)) return value.map((item) => resolve(item, omit));
  if (value === null || typeof value !== 'object') return value as JsonValue;
  const copy = Object.create(null) as Record<string, JsonValue>;
  for (const [key, item] of Object.entries(value)) if (item !== undefined) copy[key] = resolve(item, omit);
  return copy;
}
