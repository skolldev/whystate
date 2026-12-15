export const STATE_PATH_GUIDE =
  'A path into the state, such as `items[0].price` or `items.0.price`: keys joined by dots, and array indexes, plain whole numbers such as `0` or `12`, in brackets or after a dot.';

export const STATE_PATH_POINTER =
  "A path into the state, such as `items[0].price` or `items.0.price`, written as get_state's `path` input describes.";

export function parseStatePath(path: string): string[] {
  return path
    .replaceAll(/\[([^\]]*)\]/g, '.$1')
    .split('.')
    .filter((segment) => segment !== '');
}

export function formatStatePath(path: readonly (string | number)[]): string {
  return path
    .map((key, index) => (typeof key === 'number' ? `[${key}]` : index === 0 ? key : `.${key}`))
    .join('');
}
