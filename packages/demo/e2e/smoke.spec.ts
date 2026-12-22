import { SourceMap, type SourceMapPayload } from 'node:module';
import { expect, test } from './fixtures';

const shopRoute = expect.stringMatching(/^\/\?daemon=/);

test('an agent sees every change the demo app makes, with its cause and confidence', async ({ demo, daemon, agent, page }) => {
  await page.goto(`${demo.url}?daemon=${encodeURIComponent(daemon.url)}`);

  await page.getByLabel('Search').fill('ap');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('button', { name: 'Add apple' }).click();
  await page.getByRole('button', { name: 'Checkout' }).click();
  await expect(page.getByLabel('Orders')).toHaveText('1');
  await page.getByLabel('Search').fill('pe');
  await page.getByRole('button', { name: 'Refresh all' }).click();
  await expect(page.getByRole('list', { name: 'Featured' }).getByRole('listitem')).toHaveCount(2);

  const entries = await agent.entries([
    { kind: 'navigation', route: shopRoute },
    { kind: 'created', store: 'catalog#1' },
    { kind: 'created', store: 'cart#1' },
    { kind: 'change', store: 'catalog#1', paths: ['query', 'searching'], cause: { confidence: 'exact', chain: 'catalog.search' } },
    { kind: 'change', store: 'catalog#1', paths: ['searching', 'results'], cause: { confidence: 'likely', chain: 'catalog.search' } },
    { kind: 'event', event: '[Cart] itemAdded' },
    { kind: 'change', store: 'cart#1', cause: { confidence: 'exact', chain: '[Cart] itemAdded' } },
    { kind: 'change', store: 'catalog#1', paths: ['sold.apple'], cause: { confidence: 'exact', chain: 'cart.checkout > catalog.recordSale' } },
    { kind: 'change', store: 'cart#1', paths: ['orders'], cause: { confidence: 'exact', chain: 'cart.checkout' } },
    { kind: 'event', event: '[Cart] cleared' },
    { kind: 'change', store: 'cart#1', cause: { confidence: 'exact', chain: 'cart.checkout > [Cart] cleared' } },
    { kind: 'change', store: 'catalog#1', paths: ['query', 'searching'], cause: { confidence: 'exact', chain: 'catalog.search' } },
    { kind: 'change', store: 'catalog#1', paths: ['searching', 'results'], cause: { confidence: 'ambiguous', chains: ['catalog.search', 'catalog.loadFeatured'] } },
    { kind: 'change', store: 'catalog#1', paths: ['featured'], cause: { confidence: 'likely', chain: 'catalog.loadFeatured' } },
  ]);

  const added = entries.find((entry) => entry.kind === 'change' && entry['store'] === 'cart#1')!;
  expect(await agent.call('get_entry', { id: added.id })).toMatchObject({
    route: shopRoute,
    cause: { calls: [{ event: '[Cart] itemAdded', payload: { name: 'apple', price: 3 } }] },
  });
  const ambiguous = entries.find((entry) => (entry['cause'] as { confidence?: string } | undefined)?.confidence === 'ambiguous')!;
  expect(await agent.call('get_entry', { id: ambiguous.id })).toMatchObject({
    cause: {
      candidates: [
        { chain: 'catalog.search', calls: [{ store: 'catalog#1', method: 'search', args: ['pe'] }] },
        { chain: 'catalog.loadFeatured', calls: [{ store: 'catalog#1', method: 'loadFeatured', args: [] }] },
      ],
    },
  });
  expect(await agent.call('get_state', { store: 'cart' })).toMatchObject({ items: [], total: 0, orders: 1 });

  const search = entries.find((entry) => entry.kind === 'change' && (entry['cause'] as { chain?: string } | undefined)?.chain === 'catalog.search')!;
  const { stack } = (await agent.call('get_entry', { id: search.id })) as { stack: string };
  const [first] = stack.split('\n');
  expect(stack).not.toMatch(/captureStack/);
  expect(first).not.toMatch(/@ngrx|@angular|ngx-whystate|vite[\\/]deps/);
  expect(stack).not.toMatch(/vite[\\/]deps/);
  expect(await sourceOf(first!)).toBe('src/app/catalog.store.ts');
});

async function sourceOf(frame: string): Promise<string | undefined> {
  const [, url, line, column] = /\(?(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/.exec(frame.trim()) ?? [];
  if (url === undefined) return undefined;
  const script = await (await fetch(url)).text();
  const mapUrl = [...script.matchAll(/^\/\/# sourceMappingURL=(\S+)/gm)].at(-1)?.[1];
  if (mapUrl === undefined) throw new Error(`${url} has no source map`);
  const map = new SourceMap((await (await fetch(new URL(mapUrl, url))).json()) as SourceMapPayload);
  const origin = map.findOrigin(Number(line), Number(column));
  return 'fileName' in origin ? origin.fileName : undefined;
}
