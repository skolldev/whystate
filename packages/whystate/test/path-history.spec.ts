import { describe, expect, it } from 'vitest';
import { ids, useSeamThree } from './harness.ts';

interface Item {
  id: number;
  kind: string;
}

/** A path_history result. */
interface History {
  total: number;
  items: Item[];
}

describe('path_history', () => {
  describe('on the shop fixture', () => {
    const seam = useSeamThree('shop');

    /** The items path_history gives for `args`. */
    const history = async (args: Record<string, unknown>) => ((await seam.agent.call('path_history', args)) as History).items;

    it('starts from the value when the instance was created, then gives the value after each change to a parent or a child', async () => {
      const entries = await seam.entries();
      const created = entries.find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const customer = await seam.changes('cart#1', 'customer');
      const [setBerlin, moveToParis, clear, setRome] = customer;
      expect(customer.map((entry) => entry.paths)).toEqual([['customer'], ['customer.address.city'], ['customer'], ['customer']]);

      expect(await history({ store: 'cart', path: 'customer.address.city' })).toEqual([
        { id: created.id, kind: 'created', time: created.time, absent: true },
        { id: setBerlin!.id, kind: 'change', time: setBerlin!.time, value: 'Berlin', cause: { confidence: 'exact', chain: 'cart.setCustomer' } },
        { id: moveToParis!.id, kind: 'change', time: moveToParis!.time, value: 'Paris', cause: { confidence: 'exact', chain: 'cart.moveTo' } },
        { id: clear!.id, kind: 'change', time: clear!.time, absent: true, cause: { confidence: 'exact', chain: 'cart.clearCustomer' } },
        { id: setRome!.id, kind: 'change', time: setRome!.time, value: 'Rome', cause: { confidence: 'exact', chain: 'cart.setCustomer' } },
      ]);

      // A change inside the path counts too.
      expect(await history({ store: 'cart#1', path: 'customer' })).toMatchObject([
        { id: created.id, kind: 'created', value: null },
        { id: setBerlin!.id, value: { name: 'Ada', address: { city: 'Berlin', zip: '10115' } } },
        { id: moveToParis!.id, value: { name: 'Ada', address: { city: 'Paris', zip: '10115' } } },
        { id: clear!.id, value: null },
        { id: setRome!.id, value: { name: 'Ada', address: { city: 'Rome', zip: '00118' } } },
      ]);
    });

    it('gives tagged values, and the chains of an ambiguous cause', async () => {
      const [, welcome, broken] = await history({ store: 'cart', path: 'discounts' });
      expect(welcome).toMatchObject({ kind: 'change', value: { $type: 'Map', entries: [['WELCOME', 0.5]] } });
      expect(broken).toMatchObject({
        value: { $type: 'Map', entries: [['WELCOME', 0.5], ['BROKEN', { $type: 'Number', value: 'NaN' }]] },
      });

      expect(await history({ store: 'cart', path: 'placedAt' })).toMatchObject([
        { kind: 'created', value: null },
        { kind: 'change', value: { $type: 'Date', value: '2026-12-13T10:00:00.000Z' } },
      ]);
      expect(await history({ store: 'cart', path: 'items[1].tags' })).toMatchObject([
        { kind: 'created', absent: true },
        // Adding the first item replaced the whole array, a parent of the path, which still has no second item.
        { kind: 'change', absent: true, cause: { chain: 'cart.addItem' } },
        { kind: 'change', value: { $type: 'Set', values: [] }, cause: { chain: 'cart.addItem' } },
        { kind: 'change', value: { $type: 'Set', values: ['ripe'] } },
      ]);
      expect(await history({ store: 'cart', path: 'handling' })).toMatchObject([
        { kind: 'created', value: 0 },
        { kind: 'change', value: 2, cause: { confidence: 'ambiguous', chains: ['cart.quoteShipping', 'cart.quoteHandling'] } },
      ]);
      expect(await history({ store: 'cart', path: 'shipping' })).toMatchObject([
        { kind: 'created', value: 0 },
        { value: 5, cause: { confidence: 'likely', chain: 'cart.quoteShipping' } },
        { value: 7, cause: { confidence: 'likely', chain: 'cart.quoteShipping' } },
        { value: 0, cause: { confidence: 'unknown' } },
      ]);
    });

    it('follows an array, and an element of it, across a change that appended to it', async () => {
      const [apple, pear, ripe] = await seam.changes('cart#1', 'items');
      // Adding the first item replaced the empty array; the pear was appended; tagging it replaced the array.
      expect([apple, pear, ripe].map((entry) => entry!.paths)).toEqual([['items'], ['items[1]'], ['items']]);

      expect(await history({ store: 'cart', path: 'items' })).toMatchObject([
        { kind: 'created', value: [] },
        { id: apple!.id, value: [{ name: 'apple' }] },
        { id: pear!.id, value: [{ name: 'apple' }, { name: 'pear' }] },
        { id: ripe!.id, value: [{ name: 'apple' }, { name: 'pear', tags: { values: ['ripe'] } }] },
      ]);
      // Appending the pear left the first item where it was.
      expect(await history({ store: 'cart', path: 'items[0].name' })).toMatchObject([
        { kind: 'created', absent: true },
        { id: apple!.id, value: 'apple' },
        { id: ripe!.id, value: 'apple' },
      ]);
      expect(await history({ store: 'cart', path: 'items[1].name' })).toMatchObject([
        { kind: 'created', absent: true },
        { id: apple!.id, absent: true },
        { id: pear!.id, value: 'pear' },
        { id: ripe!.id, value: 'pear' },
      ]);
    });

    it('gives the history of a destroyed instance by its id, up to its last change', async () => {
      const entries = await seam.entries();
      const created = entries.find((entry) => entry.kind === 'created' && entry.store === 'note#1')!;
      const write = entries.find((entry) => entry.kind === 'change' && entry.store === 'note#1')!;

      expect(await history({ store: 'note#1', path: 'text' })).toEqual([
        { id: created.id, kind: 'created', time: created.time, value: '' },
        { id: write.id, kind: 'change', time: write.time, value: 'ring twice', cause: { confidence: 'exact', chain: 'note.write' } },
      ]);
      // A name follows the store's instances one after another.
      expect(await history({ store: 'note', path: 'text' })).toMatchObject([
        { id: created.id, kind: 'created', value: '' },
        { id: write.id, kind: 'change', value: 'ring twice' },
        { kind: 'created', value: '' },
        { kind: 'change', value: 'leave at the door' },
      ]);
    });

    it('pages with since and limit, as list_entries does, giving the total that matched', async () => {
      const all = (await history({ store: 'cart', path: 'total' })) as (Item & { time: string })[];
      expect(all.map((item) => item.kind)).toEqual(['created', 'change', 'change', 'change', 'change']);

      const newest = (await seam.agent.call('path_history', { store: 'cart', path: 'total', limit: 2 })) as History;
      expect(newest.total).toBe(all.length);
      expect(ids(newest)).toEqual(ids(all.slice(3)));
      const afterStart = (await seam.agent.call('path_history', { store: 'cart', path: 'total', since: all[0]!.id, limit: 2 })) as History;
      expect(afterStart.total).toBe(all.length - 1);
      expect(ids(await history({ store: 'cart', path: 'total', since: all[0]!.id, limit: 2 }))).toEqual(
        ids(all.slice(1, 3)),
      );
      expect(ids(await history({ store: 'cart', path: 'total', since: all[2]!.time }))).toEqual(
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
      const entries = await seam.entries();
      const [oldest] = entries;
      expect(entries).not.toContainEqual(expect.objectContaining({ kind: 'created' }));
      const totals = entries.filter((entry) => entry.paths?.includes('total'));

      expect(await seam.agent.call('path_history', { store: 'cart', path: 'total' })).toEqual({
        total: totals.length + 1,
        items: [
          { id: oldest!.id, kind: 'log start', time: oldest!.time, value: 3 },
          ...totals.map((entry, index) => ({
            id: entry.id,
            kind: 'change',
            time: entry.time,
            value: [7, 12, 18][index],
            cause: { confidence: 'exact', chain: 'cart.addItem' },
          })),
        ],
      });
    });
  });
});
