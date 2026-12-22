import type { Page } from '@playwright/test';

export async function sourceOf(page: Page, frame: string): Promise<string | undefined> {
  const [, url, line] = /\(?(https?:\/\/[^\s()]+):(\d+):\d+\)?$/.exec(frame.trim()) ?? [];
  if (url === undefined) return undefined;
  const lines = (await (await page.request.get(url)).text()).split('\n').slice(0, Number(line));
  return lines.findLast((text) => text.startsWith('// '))?.slice('// '.length);
}
