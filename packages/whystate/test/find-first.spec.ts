import { describe, expect, it } from 'vitest';
import { useSeamThree } from './harness.ts';

/** NaN, as get_state tags it. */
const nan = { $type: 'Number', value: 'NaN' };

describe('find_first', () => {
  describe('on the shop fixture', () => {
    const seam = useSeamThree('shop');

    /** The changes of cart#1 that touched `path`, oldest first, to take ids from. */
    const changesTo = (path: string) => seam.changes('cart#1', path);

    it('finds the first change after which the value equals a given one, echoing the condition', async () => {
      const [, seven] = await changesTo('total');

      expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', equals: 7 })).toEqual({
        found: 'change',
        equals: 7,
        id: seven!.id,
        time: seven!.time,
        value: 7,
        cause: { confidence: 'exact', chain: 'cart.addItem' },
      });
    });

    it('compares tagged values by deep equality on their tagged form, whatever the order of keys', async () => {
      const [placed] = await changesTo('placedAt');
      const [, , ripe] = await changesTo('items[1].tags');
      const [, , , rome] = await changesTo('customer');

      expect(
        await seam.agent.call('find_first', { store: 'cart', path: 'placedAt', equals: { $type: 'Date', value: '2026-12-13T10:00:00.000Z' } }),
      ).toMatchObject({ found: 'change', id: placed!.id, cause: { chain: 'cart.place' } });
      expect(
        await seam.agent.call('find_first', { store: 'cart', path: 'items[1].tags', equals: { $type: 'Set', values: ['ripe'] } }),
      ).toMatchObject({ found: 'change', id: ripe!.id, value: { $type: 'Set', values: ['ripe'] }, cause: { chain: 'cart.tagItem' } });
      expect(
        await seam.agent.call('find_first', {
          store: 'cart',
          path: 'customer',
          equals: { address: { zip: '00118', city: 'Rome' }, name: 'Ada' },
        }),
      ).toMatchObject({ found: 'change', id: rome!.id, value: { name: 'Ada', address: { city: 'Rome', zip: '00118' } } });
    });

    it('finds the change that appended an element, on the array and on the element', async () => {
      const [, pear] = await seam.changes('cart#1', 'items');
      expect(pear!.paths).toEqual(['items[1]']);

      expect(await seam.agent.call('find_first', { store: 'cart', path: 'items[1].name', equals: 'pear' })).toMatchObject({
        found: 'change',
        id: pear!.id,
        cause: { chain: 'cart.addItem' },
      });
      expect(
        await seam.agent.call('find_first', {
          store: 'cart',
          path: 'items',
          equals: [
            { name: 'apple', price: 3, tags: { $type: 'Set', values: ['fruit'] } },
            { name: 'pear', price: 4, tags: { $type: 'Set', values: [] } },
          ],
        }),
      ).toMatchObject({ found: 'change', id: pear!.id });
    });

    it('finds the first change after which the value is NaN, passed as get_state tags it', async () => {
      const [, , , broken] = await changesTo('total');

      expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', equals: nan })).toEqual({
        found: 'change',
        equals: nan,
        id: broken!.id,
        time: broken!.time,
        value: nan,
        cause: { confidence: 'exact', chain: 'cart.applyDiscount' },
      });
    });

    it('finds the first change after which a string matches a regular expression, with flags inline', async () => {
      const [, , , rome] = await changesTo('customer');

      expect(await seam.agent.call('find_first', { store: 'cart', path: 'customer.address.city', matches: '(?i:ro)' })).toEqual({
        found: 'change',
        matches: '(?i:ro)',
        id: rome!.id,
        time: rome!.time,
        value: 'Rome',
        cause: { confidence: 'exact', chain: 'cart.setCustomer' },
      });
    });

    it('applies matches to strings only', async () => {
      // `customer` is null, then objects; `total` ends as a tagged NaN: none of them is a string.
      expect(await seam.agent.call('find_first', { store: 'cart', path: 'customer', matches: '' })).toMatchObject({ found: 'none' });
      expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', matches: 'NaN' })).toMatchObject({ found: 'none' });
    });

    it('labels a value that already meets the condition at the start as already true, not a change', async () => {
      const created = (await seam.entries()).find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;

      expect(await seam.agent.call('find_first', { store: 'cart', path: 'customer', equals: null })).toEqual({
        found: 'already true',
        equals: null,
        id: created.id,
        from: 'created',
        time: created.time,
        value: null,
      });
    });

    it('starts after a given entry id or at a given time', async () => {
      const [berlin, paris, clear] = await changesTo('customer');
      const totals = await changesTo('total');
      const broken = totals.at(-1)!;

      expect(await seam.agent.call('find_first', { store: 'cart', path: 'customer', equals: null, since: berlin!.id })).toMatchObject({
        found: 'change',
        id: clear!.id,
        cause: { chain: 'cart.clearCustomer' },
      });
      expect(await seam.agent.call('find_first', { store: 'cart', path: 'customer', equals: null, since: paris!.time })).toMatchObject({
        found: 'change',
        id: clear!.id,
      });
      // A string of digits is an entry id, not a year.
      expect(await seam.agent.call('find_first', { store: 'cart', path: 'customer', equals: null, since: String(berlin!.id) })).toMatchObject({
        found: 'change',
        id: clear!.id,
      });

      // At `since` the value is NaN already: the start is `since` itself.
      expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', equals: nan, since: broken.id })).toEqual({
        found: 'already true',
        equals: nan,
        id: broken.id,
        from: 'since',
        time: broken.time,
        value: nan,
      });
    });

    it('says plainly that nothing matched, without an error', async () => {
      const created = (await seam.entries()).find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const totals = await changesTo('total');

      expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', equals: 100 })).toEqual({
        found: 'none',
        equals: 100,
        searchedFrom: created.id,
        changesTested: totals.length,
      });
    });

    it('gives the chains of an ambiguous cause', async () => {
      expect(await seam.agent.call('find_first', { store: 'cart', path: 'handling', equals: 2 })).toMatchObject({
        found: 'change',
        cause: { confidence: 'ambiguous', chains: ['cart.quoteShipping', 'cart.quoteHandling'] },
      });
    });

    it('searches a destroyed instance by its id, up to its last change', async () => {
      const [write] = await seam.changes('note#1');

      expect(await seam.agent.call('find_first', { store: 'note#1', path: 'text', equals: 'ring twice' })).toMatchObject({
        found: 'change',
        id: write!.id,
        cause: { chain: 'note.write' },
      });
      // note#2, alive, is the one that says this.
      expect(await seam.agent.call('find_first', { store: 'note#1', path: 'text', matches: 'door' })).toMatchObject({
        found: 'none',
        changesTested: 1,
      });
    });

    it('stops a pattern that runs too long, rather than hang the daemon', async () => {
      expect(await seam.agent.callError('find_first', { store: 'note', path: 'text', matches: '^(((.+)+)+)+X$' })).toContain('without finishing');
      expect(await seam.agent.call('find_first', { store: 'note', path: 'text', matches: 'door$' })).toMatchObject({
        found: 'change',
        value: 'leave at the door',
      });
    });

    it('uses matches when equals: null comes with it, as from a client that sends null for each unused input', async () => {
      const [, , , rome] = await changesTo('customer');

      const found = await seam.agent.call('find_first', { store: 'cart', path: 'customer.address.city', matches: '^Ro', equals: null });

      expect(found).toMatchObject({ found: 'change', matches: '^Ro', id: rome!.id });
      expect(found).not.toHaveProperty('equals');
    });

    it('refuses a call with neither equals nor matches, naming both and how to look for null', async () => {
      for (const args of [{}, { matches: null }]) {
        const error = await seam.agent.callError('find_first', { store: 'cart', path: 'total', ...args });
        expect(error).toContain('equals');
        expect(error).toContain('matches');
        expect(error).toContain('equals: null');
      }
    });

    it('refuses a bad regular expression, and a path with no value', async () => {
      expect(await seam.agent.callError('find_first', { store: 'cart', path: 'customer.name', matches: '(' })).toContain(
        'not a valid regular expression',
      );
      expect(await seam.agent.callError('find_first', { store: 'cart', path: 'totl', equals: null })).toContain('cart#1 has no value at totl');
      expect(await seam.agent.callError('find_first', { store: 'basket', path: 'total', equals: null })).toBe(
        await seam.agent.callError('get_state', { store: 'basket', path: 'total' }),
      );
    });
  });

  describe('on a capped log', () => {
    const seam = useSeamThree('capped');

    it('starts at the oldest entry still in the log when the creation was dropped', async () => {
      const [oldest] = await seam.entries();

      expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', equals: 3 })).toEqual({
        found: 'already true',
        equals: 3,
        id: oldest!.id,
        from: 'log start',
        time: oldest!.time,
        value: 3,
      });
      // A `since` dropped from the log starts there too.
      expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', equals: 3, since: oldest!.id - 1 })).toMatchObject({
        found: 'already true',
        id: oldest!.id,
        from: 'log start',
      });
    });
  });
});
