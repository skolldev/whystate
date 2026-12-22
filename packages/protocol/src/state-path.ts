export interface StatePathSegment {
  key: string;
  quoted: boolean;
}

const SEGMENT = /\["([^"\\]*(?:\\[^][^"\\]*)*)"\]|\['([^'\\]*(?:\\[^][^'\\]*)*)'\]|\[([^\]]*)\]?|([^.[]+)/g;

export function parseStatePathSegments(path: string): StatePathSegment[] {
  return [...path.matchAll(SEGMENT)]
    .map(([, double, single, bracketed, bare]) => {
      const quoted = double ?? single;
      return quoted === undefined ?
          { key: bracketed ?? bare ?? '', quoted: false }
        : { key: quoted.replaceAll(/\\([^])/g, '$1'), quoted: true };
    })
    .filter(({ key, quoted }) => quoted || key !== '');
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
