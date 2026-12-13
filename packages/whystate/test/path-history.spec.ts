import { describe, expect, it } from 'vitest';
import { useSeamThree } from './harness.ts';

interface Entry {
  id: number;
  kind: string;
  store?: string;
  time: string;
  paths?: string[];
}

interface Item {
  id: number;
  kind: string;
}

const ids = (items: unknown) => (items as Item[]).map((item) => item.id);

describe('path_history', () => {
  describe('on the shop fixture', () => {
    const seam = useSeamThree('shop');

    /** The entries of the shop log, oldest first, to take ids from. */
    const log = async () => (await seam.agent.call('list_changes', { limit: 1000 })) as Entry[];

    it('starts from the value when the instance was created, then gives the value after each change to a parent or a child', async () => {
      const entries = await log();
      const created = entries.find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const customer = (await seam.agent.call('list_changes', { store: 'cart#1', path: 'customer' })) as Entry[];
      const [setBerlin, moveToParis, clear, setRome] = customer;
      expect(customer.map((entry) => entry.paths)).toEqual([['customer'], ['customer.address.city'], ['customer'], ['customer']]);

      expect(await seam.agent.call('path_history', { store: 'cart', path: 'customer.address.city' })).toEqual([
        { id: created.id, kind: 'start', from: 'created', time: created.time, absent: true },
        { id: setBerlin!.id, kind: 'change', time: setBerlin!.time, value: 'Berlin', cause: { confidence: 'exact', chain: 'setCustomer' } },
        { id: moveToParis!.id, kind: 'change', time: moveToParis!.time, value: 'Paris', cause: { confidence: 'exact', chain: 'moveTo' } },
        { id: clear!.id, kind: 'change', time: clear!.time, absent: true, cause: { confidence: 'exact', chain: 'clearCustomer' } },
        { id: setRome!.id, kind: 'change', time: setRome!.time, value: 'Rome', cause: { confidence: 'exact', chain: 'setCustomer' } },
      ]);

      // A change inside the path counts too.
      expect(await seam.agent.call('path_history', { store: 'cart#1', path: 'customer' })).toMatchObject([
        { id: created.id, kind: 'start', value: null },
        { id: setBerlin!.id, value: { name: 'Ada', address: { city: 'Berlin', zip: '10115' } } },
        { id: moveToParis!.id, value: { name: 'Ada', address: { city: 'Paris', zip: '10115' } } },
        { id: clear!.id, value: null },
        { id: setRome!.id, value: { name: 'Ada', address: { city: 'Rome', zip: '00118' } } },
      ]);
    });

    it('gives tagged values, and the candidates of an ambiguous cause', async () => {
      const [, welcome, broken] = (await seam.agent.call('path_history', { store: 'cart', path: 'discounts' })) as Item[];
      expect(welcome).toMatchObject({ kind: 'change', value: { $type: 'Map', entries: [['WELCOME', 0.5]] } });
      expect(broken).toMatchObject({
        value: { $type: 'Map', entries: [['WELCOME', 0.5], ['BROKEN', { $type: 'Number', value: 'NaN' }]] },
      });

      expect(await seam.agent.call('path_history', { store: 'cart', path: 'placedAt' })).toMatchObject([
        { kind: 'start', value: null },
        { kind: 'change', value: { $type: 'Date', value: '2026-12-13T10:00:00.000Z' } },
      ]);
      expect(await seam.agent.call('path_history', { store: 'cart', path: 'items[1].tags' })).toMatchObject([
        { kind: 'start', absent: true },
        // Adding the first item replaced the whole array, a parent of the path, which still has no second item.
        { kind: 'change', absent: true, cause: { chain: 'addItem' } },
        { kind: 'change', value: { $type: 'Set', values: [] }, cause: { chain: 'addItem' } },
        { kind: 'change', value: { $type: 'Set', values: ['ripe'] } },
      ]);
      expect(await seam.agent.call('path_history', { store: 'cart', path: 'handling' })).toMatchObject([
        { kind: 'start', value: 0 },
        { kind: 'change', value: 2, cause: { confidence: 'ambiguous', candidates: ['quoteShipping', 'quoteHandling'] } },
      ]);
      expect(await seam.agent.call('path_history', { store: 'cart', path: 'shipping' })).toMatchObject([
        { kind: 'start', value: 0 },
        { value: 5, cause: { confidence: 'likely', chain: 'quoteShipping' } },
        { value: 7, cause: { confidence: 'likely', chain: 'quoteShipping' } },
        { value: 0, cause: { confidence: 'unknown' } },
      ]);
    });

    it('gives the history of a destroyed instance by its id, up to its last change', async () => {
      const entries = await log();
      const created = entries.find((entry) => entry.kind === 'created' && entry.store === 'note#1')!;
      const write = entries.find((entry) => entry.kind === 'change' && entry.store === 'note#1')!;

      expect(await seam.agent.call('path_history', { store: 'note#1', path: 'text' })).toEqual([
        { id: created.id, kind: 'start', from: 'created', time: created.time, value: '' },
        { id: write.id, kind: 'change', time: write.time, value: 'ring twice', cause: { confidence: 'exact', chain: 'write' } },
      ]);
      // A name picks the live instance, as get_state does.
      expect(await seam.agent.call('path_history', { store: 'note', path: 'text' })).toMatchObject([
        { kind: 'start', value: '' },
        { kind: 'change', value: 'leave at the door' },
      ]);
    });

    it('pages with since and limit, as list_changes does', async () => {
      const all = (await seam.agent.call('path_history', { store: 'cart', path: 'total' })) as (Item & { time: string })[];
      expect(all.map((item) => item.kind)).toEqual(['start', 'change', 'change', 'change', 'change']);

      expect(ids(await seam.agent.call('path_history', { store: 'cart', path: 'total', limit: 2 }))).toEqual(ids(all.slice(3)));
      expect(ids(await seam.agent.call('path_history', { store: 'cart', path: 'total', since: all[0]!.id, limit: 2 }))).toEqual(
        ids(all.slice(1, 3)),
      );
      expect(ids(await seam.agent.call('path_history', { store: 'cart', path: 'total', since: all[2]!.time }))).toEqual(
        ids(all.slice(2)),
      );
    });

    it('refuses a store or path it cannot find, as get_state does', async () => {
      expect(await seam.agent.callError('path_history', { store: 'basket', path: 'total' })).toBe(
        await seam.agent.callError('get_state', { store: 'basket', path: 'total' }),
      );
      expect(await seam.agent.callError('path_history', { store: 'cart', path: 'totl' })).toContain('cart#1 has no value at totl');
      // An index reads an array only as the changes name it, so the value read and the changes listed agree.
      expect(await seam.agent.callError('path_history', { store: 'cart', path: 'items[01].name' })).toContain('no value at items[01].name');
    });
  });

  describe('on a capped log', () => {
    const seam = useSeamThree('capped');

    it('starts at the oldest entry still in the log when the creation was dropped', async () => {
      const entries = (await seam.agent.call('list_changes')) as Entry[];
      const [oldest] = entries;
      expect(entries).not.toContainEqual(expect.objectContaining({ kind: 'created' }));
      const totals = entries.filter((entry) => entry.paths?.includes('total'));

      expect(await seam.agent.call('path_history', { store: 'cart', path: 'total' })).toEqual([
        { id: oldest!.id, kind: 'start', from: 'oldest', time: oldest!.time, value: 3 },
        ...totals.map((entry, index) => ({
          id: entry.id,
          kind: 'change',
          time: entry.time,
          value: [7, 12, 18][index],
          cause: { confidence: 'exact', chain: 'addItem' },
        })),
      ]);
    });
  });
});
