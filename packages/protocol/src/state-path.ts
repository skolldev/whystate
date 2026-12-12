/**
 * Paths into a store's serialized state, as agents write them in `get_state`
 * and developers in `withWhyState(name, { exclude })`: `items[0].name` or
 * `items.0.name`.
 */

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
