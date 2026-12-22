export interface StatePathSegment {
  key: string;
  wildcard: boolean;
}

const SEGMENT = /\[\s*"([^"\\]*(?:\\[^][^"\\]*)*)"\s*\]|\[\s*'([^'\\]*(?:\\[^][^'\\]*)*)'\s*\]|\[([^\]]*)\]?|([^.[]+)/g;

export function parseStatePathSegments(path: string): StatePathSegment[] {
  return [...path.matchAll(SEGMENT)].flatMap(([, double, single, bracketed, bare]) => {
    const quoted = double ?? single;
    if (quoted !== undefined) return [{ key: quoted.replaceAll(/\\([^])/g, '$1'), wildcard: false }];
    const key = bracketed ?? bare ?? '';
    return key === '' ? [] : [{ key, wildcard: key === '*' }];
  });
}

export function parseStatePath(path: string): string[] {
  return parseStatePathSegments(path).map(({ key }) => key);
}

export function formatStatePath(path: readonly (string | number)[]): string {
  return path
    .map((key, index) => {
      if (typeof key === 'number') return `[${key}]`;
      if (key === '' || key === '*' || /[.[\]]/.test(key)) return `["${key.replaceAll(/["\\]/g, '\\$&')}"]`;
      return index === 0 ? key : `.${key}`;
    })
    .join('');
}
