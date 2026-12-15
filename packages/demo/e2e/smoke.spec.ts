import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/** The shop's page: the root route, with the `?daemon=` the test opens it with. */
const shopRoute = expect.stringMatching(/^\/\?daemon=/);

test('an agent sees every change the demo app makes, with its cause and confidence', async ({ demo, daemon, agent, page }) => {
  // The page comes last, so it closes before the daemon stops.
  await page.goto(`${demo.url}?daemon=${encodeURIComponent(daemon.url)}`);

  // An rxMethod: its synchronous part, then the backend's answer.
  await page.getByLabel('Search').fill('ap');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('button', { name: 'Add apple' }).click();
  // A method that calls into another store and dispatches an event.
  await page.getByRole('button', { name: 'Checkout' }).click();
  await expect(page.getByLabel('Orders')).toHaveText('1');
  // A search and an async method in flight at once.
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
    // The search answers while the featured products are still loading.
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

  // The stack starts at the store's code, with the leading frames that are
  // whystate's, NgRx's or Angular's trimmed, as the dev server names their
  // files: NgRx and Angular from Vite's prebundled dependencies (`vite/deps/`),
  // whystate, which the demo excludes from prebundling, from the app's bundle.
  // Only a real dev server names files this way, so seam 1 can't check it.
  const search = entries.find((entry) => entry.kind === 'change' && (entry['cause'] as { chain?: string } | undefined)?.chain === 'catalog.search')!;
  const { stack } = (await agent.call('get_entry', { id: search.id })) as { stack: string };
  const [first] = stack.split('\n');
  expect(stack).not.toMatch(/captureStack/);
  expect(first).not.toMatch(/@ngrx|@angular|ngx-whystate|vite[\\/]deps/);
  // Below it too, the stack holds only the app's frames: none of the dependencies the dev server prebundles.
  expect(stack).not.toMatch(/vite[\\/]deps/);
  expect(await sourceOf(page, first!)).toBe('src/app/catalog.store.ts');
});

/**
 * The source file a stack frame's line comes from. Frames name the dev
 * server's bundles (ADR 16), so this reads the bundle and finds the comment
 * esbuild puts before each module when it doesn't minify (`// src/app/x.ts`).
 */
async function sourceOf(page: Page, frame: string): Promise<string | undefined> {
  const [, url, line] = /\(?(https?:\/\/[^\s()]+):(\d+):\d+\)?$/.exec(frame.trim()) ?? [];
  if (url === undefined) return undefined;
  const lines = (await (await page.request.get(url)).text()).split('\n').slice(0, Number(line));
  return lines.findLast((text) => text.startsWith('// '))?.slice('// '.length);
}
