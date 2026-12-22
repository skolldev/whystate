import { SourceMap, type SourceMapPayload } from 'node:module';

export async function sourceOf(frame: string): Promise<string | undefined> {
  const [, url, line, column] = /\(?(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/.exec(frame.trim()) ?? [];
  if (url === undefined) return undefined;
  const script = await (await fetch(url)).text();
  const mapUrl = [...script.matchAll(/^\/\/# sourceMappingURL=(\S+)/gm)].at(-1)?.[1];
  if (mapUrl === undefined) throw new Error(`${url} has no source map`);
  const map = new SourceMap((await (await fetch(new URL(mapUrl, url))).json()) as SourceMapPayload);
  const origin = map.findOrigin(Number(line), Number(column));
  return 'fileName' in origin ? origin.fileName : undefined;
}
