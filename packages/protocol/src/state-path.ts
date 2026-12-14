/**
 * Paths into a store's serialized state, as agents write them in `get_state`
 * and developers in `withWhyState(name, { exclude })`: `items[0].name` or
 * `items.0.name`.
 */

/**
 * What an agent is told about writing a path. get_state's `path` input
 * description includes it, and the other MCP tools that take a path point
 * there, so it is in tools/list once.
 */
export const STATE_PATH_GUIDE =
  'A path into the state, such as `items[0].price` or `items.0.price`: keys joined by dots, and array indexes, plain whole numbers such as `0` or `12`, in brackets or after a dot.';

/**
 * What the MCP tools that take a path, other than get_state, say about writing
 * one: an example and a pointer to STATE_PATH_GUIDE in get_state's `path` input.
 */
export const STATE_PATH_POINTER =
  "A path into the state, such as `items[0].price` or `items.0.price`, written as get_state's `path` input describes.";

/** Splits `items[0].name` or `items.0.name` into `['items', '0', 'name']`. */
export function parseStatePath(path: string): string[] {
  return path
    .replaceAll(/\[([^\]]*)\]/g, '.$1')
    .split('.')
    .filter((segment) => segment !== '');
}

/** `['items', 0, 'name']` as `items[0].name`. The root is `''`. */
export function formatStatePath(path: readonly (string | number)[]): string {
  return path
    .map((key, index) => (typeof key === 'number' ? `[${key}]` : index === 0 ? key : `.${key}`))
    .join('');
}
