import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFixture, useSeamThree, type Entry } from './harness.ts';

/** The most bytes of compact JSON any one response holds (ADR 30). */
const CAP = 20_000;

/** The size of a value as compact JSON, as the cap and an `Omitted` marker count it. */
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const omitted = (bytes: number) => ({ $type: 'Omitted', bytes });

/** The value of `notes` in the `large` fixture, and of each product's description after `load`. */
const NOTES = 'notes '.repeat(4000);

describe('the response cap', () => {
  describe('on the large fixture', () => {
    const seam = useSeamThree('large');

    /** The fixture's entries, by what they did. */
    async function entries() {
      const all = await seam.entries();
      const change = (chain: string) => all.find((entry) => entry.kind === 'change' && (entry['cause'] as { chain?: string }).chain === chain)!;
      return {
        all,
        created: all.find((entry) => entry.kind === 'created')!,
        event: all.find((entry) => entry.kind === 'event')!,
        imported: change('[Catalog] imported'),
        load: change('catalog.load'),
        rename: change('catalog.rename'),
        write: change('catalog.write'),
        ticks: all.filter((entry) => entry.kind === 'change' && (entry['cause'] as { chain?: string }).chain === 'catalog.tick'),
      };
    }

    it('keeps every response of every tool within the cap', async () => {
      const { all, created, write } = await entries();
      const calls: [string, Record<string, unknown>][] = [
        ['list_sessions', {}],
        ['list_stores', {}],
        ['get_state', { store: 'catalog' }],
        ['get_state', { store: 'catalog', path: 'products' }],
        ['get_state', { store: 'catalog', path: 'notes' }],
        ['get_state', { store: 'catalog', at: write.id }],
        ['list_entries', { limit: 5000 }],
        ['list_entries', { since: 0, limit: 5000 }],
        ['summarize_entries', {}],
        ['path_history', { store: 'catalog', path: '', limit: 5000 }],
        ['path_history', { store: 'catalog', path: 'products', since: 0, limit: 5000 }],
        ['find_first', { store: 'catalog', path: 'notes', matches: '^notes' }],
        ['find_first', { store: 'catalog', path: '', matches: 'never' }],
        ['find_first', { store: 'catalog', path: '', equals: NOTES }],
        ['diff', { store: 'catalog', from: created.id }],
        ['diff', { store: 'catalog', from: created.id, path: 'products' }],
        ...all.map((entry): [string, Record<string, unknown>] => ['get_entry', { id: entry.id }]),
        ['export_session', { path: join(dirname(seam.file('.keep', '')), 'large.whystate.json') }],
      ];
      for (const [tool, args] of calls) {
        const text = await seam.agent.text(tool, args);
        expect(Buffer.byteLength(text), `${tool} ${JSON.stringify(args)}`).toBeLessThanOrEqual(CAP);
      }
    });

    it('gives the top-level keys of a large state, with each large one as an Omitted marker of its size, and more of it at its path', async () => {
      const state = (await seam.agent.call('get_state', { store: 'catalog' })) as Record<string, unknown>;
      expect(state).toEqual({ products: { $type: 'Omitted', bytes: expect.any(Number) }, notes: omitted(bytesOf(NOTES)), ticks: 130 });

      // The value at a marker's path is shown, with its own largest values as markers until it fits.
      const products = (await seam.agent.call('get_state', { store: 'catalog', path: 'products' })) as unknown[];
      expect(products).toHaveLength(40);
      expect(bytesOf(products)).toBeLessThanOrEqual(CAP);
      const shown = products.filter((product) => (product as { $type?: string }).$type !== 'Omitted');
      const left = products.findIndex((product) => (product as { $type?: string }).$type === 'Omitted');
      expect(shown.length).toBeGreaterThan(0);
      expect(left).not.toBe(-1);
      expect(shown[0]).toEqual({ name: 'first', description: expect.stringMatching(/^v2 lorem ipsum/) });
      // Each marker's size is its value's, which its path gives in full.
      const full = await Promise.all(products.map((_, index) => seam.agent.call('get_state', { store: 'catalog', path: `products[${index}]` })));
      expect(full[left]).toEqual({ name: `product ${left}`, description: expect.stringMatching(/^v2 lorem ipsum/) });
      expect(products[left]).toEqual(omitted(bytesOf(full[left])));
      expect(state['products']).toEqual(omitted(bytesOf(full)));
    });

    it('cuts a single string over the cap, and says so in the marker', async () => {
      const notes = (await seam.agent.call('get_state', { store: 'catalog', path: 'notes' })) as { $type: string; bytes: number; start: string };
      expect(notes).toEqual({ $type: 'Omitted', bytes: bytesOf(NOTES), start: expect.any(String) });
      expect(NOTES.startsWith(notes.start)).toBe(true);
      expect(notes.start.length).toBeGreaterThan(CAP / 2);
      expect(bytesOf(notes)).toBeLessThanOrEqual(CAP);
    });

    it('gives a path_history item an Omitted value over 2,000 bytes rather than fewer items', async () => {
      const { created, imported, load, rename } = await entries();
      const history = (await seam.agent.call('path_history', { store: 'catalog', path: 'products' })) as {
        total: number;
        items: { id: number; value: unknown }[];
      };
      expect(history.total).toBe(4);
      expect(history.items.map((item) => item.id)).toEqual([created.id, imported.id, load.id, rename.id]);
      expect(history.items[0]!.value).toEqual([]);
      for (const item of history.items.slice(1)) expect(item.value).toEqual({ $type: 'Omitted', bytes: expect.any(Number) });
      // Its path, at its id, gives the value.
      const atLoad = await seam.agent.call('get_state', { store: 'catalog', path: 'products[3]', at: load.id });
      expect(atLoad).toEqual({ name: 'product 3', description: expect.stringMatching(/^v2 /) });
    });

    it('gives the newest entries that fit without since, the first after it with since, and the total that matched', async () => {
      const { all } = await entries();
      const summary = (await seam.agent.call('summarize_entries', {})) as { total: number };
      expect(all).toHaveLength(summary.total);

      const newest = (await seam.agent.call('list_entries', { limit: 5000 })) as { total: number; entries: Entry[] };
      expect(newest.total).toBe(all.length);
      expect(newest.entries.length).toBeLessThan(all.length);
      expect(newest.entries.length).toBeGreaterThan(50);
      expect(newest.entries).toEqual(all.slice(-newest.entries.length));

      // Paging forward from the last id returned skips nothing.
      const paged: Entry[] = [];
      let since = 0;
      for (;;) {
        const page = (await seam.agent.call('list_entries', { since, limit: 5000 })) as { total: number; entries: Entry[] };
        expect(page.total).toBe(all.filter((entry) => entry.id > since).length);
        expect(page.entries).toEqual(all.filter((entry) => entry.id > since).slice(0, page.entries.length));
        paged.push(...page.entries);
        if (page.entries.length === page.total) break;
        since = page.entries.at(-1)!.id;
      }
      expect(paged).toEqual(all);
    });

    it('gives a diff item, a call argument and an event payload over 2,000 bytes as an Omitted marker when the whole does not fit', async () => {
      const { created, event, load } = await entries();

      const diff = (await seam.agent.call('diff', { store: 'catalog', from: created.id })) as { diff: { path: string; after: unknown }[] };
      expect(diff.diff.find((item) => item.path === 'products')).toEqual({ op: 'replace', path: 'products', before: [], after: { $type: 'Omitted', bytes: expect.any(Number) } });

      const change = (await seam.agent.call('get_entry', { id: load.id })) as Record<string, unknown>;
      expect(change).toMatchObject({
        cause: { calls: [{ store: 'catalog#1', method: 'load', args: { $type: 'Omitted' } }] },
        diff: [{ op: 'replace', path: 'products', before: { $type: 'Omitted' }, after: { $type: 'Omitted' } }],
      });

      const dispatched = (await seam.agent.call('get_entry', { id: event.id })) as Record<string, unknown>;
      expect(dispatched).toMatchObject({ event: '[Catalog] imported', payload: { $type: 'Omitted' } });
    });

    it('accepts a limit far above what fits', async () => {
      const { all } = await entries();
      const result = (await seam.agent.call('path_history', { store: 'catalog', path: 'ticks', limit: 5000 })) as { total: number; items: unknown[] };
      expect(result.total).toBe(all.filter((entry) => entry.kind === 'created' || (entry['paths'] as string[] | undefined)?.includes('ticks')).length);
    });

    it('keeps an error within the cap, even one that names a long input', async () => {
      const error = await seam.agent.callError('get_state', { store: 'catalog', path: `missing${'x'.repeat(30_000)}` });
      expect(error).toMatch(/^.*missing/);
      expect(Buffer.byteLength(error)).toBeLessThanOrEqual(CAP);
    });

    it('refuses an Omitted marker as find_first equals, and says to pass the value itself', async () => {
      const state = (await seam.agent.call('get_state', { store: 'catalog' })) as Record<string, unknown>;
      const error = await seam.agent.callError('find_first', { store: 'catalog', path: 'notes', equals: state['notes'] });
      expect(error).toMatch(/Omitted/);
      expect(error).toMatch(/pass the value itself/i);
    });

    it('exports full values: the export imports and answers get_state at a path inside a large value as before', async () => {
      const path = join(dirname(seam.file('.keep', '')), 'exported.whystate.json');
      const { session: original } = (await seam.agent.call('export_session', { path })) as { session: string };
      expect(readFileSync(path, 'utf8')).not.toMatch(/Omitted/);

      const { session: copy } = (await seam.agent.call('import_session', { path })) as { session: string };
      for (const args of [{ path: 'products[7].description' }, { path: 'notes' }, {}]) {
        expect(await seam.agent.call('get_state', { store: 'catalog', session: copy, ...args })).toEqual(
          await seam.agent.call('get_state', { store: 'catalog', session: original, ...args }),
        );
      }
      expect(await seam.agent.call('get_state', { store: 'catalog', session: copy, path: 'products[7].description' })).toMatch(/^v2 lorem ipsum/);
    });
  });

  describe('on a state with a value of many small items', () => {
    const seam = useSeamThree();

    it('cuts it when no value inside it is worth replacing, and says so in the marker', async () => {
      // The large fixture, with `notes` written as an array of 5,000 numbers rather than a string.
      const document = readFixture('large') as { entries: { kind: string; patch?: { path: string; value?: unknown }[] }[] };
      const readings = Array.from({ length: 5000 }, (_, index) => 10_000 + index);
      const write = document.entries.find((entry) => entry.kind === 'change' && entry.patch?.[0]?.path === '/notes')!;
      write.patch![0]!.value = readings;
      const { session } = (await seam.agent.call('import_session', { path: seam.file('readings.whystate.json', JSON.stringify(document)) })) as {
        session: string;
      };

      const notes = (await seam.agent.call('get_state', { store: 'catalog', session, path: 'notes' })) as { $type: string; bytes: number; start: number[] };
      expect(notes).toEqual({ $type: 'Omitted', bytes: bytesOf(readings), start: readings.slice(0, notes.start.length) });
      expect(notes.start.length).toBeGreaterThan(1000);
      expect(bytesOf(notes)).toBeLessThanOrEqual(CAP);
      expect(await seam.agent.call('get_state', { store: 'catalog', session, path: 'notes[4999]' })).toBe(14_999);
    });
  });
});
