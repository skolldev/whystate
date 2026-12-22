import { describe, expect, it } from 'vitest';
import { useSeamThree } from './harness.ts';

describe('diff', () => {
  describe('on the shop fixture', () => {
    const seam = useSeamThree('shop');

    const changesTo = (path: string) => seam.changes('cart#1', path);

    it('gives an empty diff when nothing in the instance changed', async () => {
      const [, seven] = await changesTo('total');
      const notes = await seam.changes('note');

      expect(await seam.agent.call('diff', { store: 'cart', from: seven!.id, to: seven!.id })).toEqual({ store: 'cart#1', diff: [] });
      expect(await seam.agent.call('diff', { store: 'cart', from: notes[0]!.id, to: notes.at(-1)!.id })).toEqual({ store: 'cart#1', diff: [] });
    });

    it('gives each changed path with its value before and after, nested values and whole arrays', async () => {
      const created = (await seam.entries()).find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const [, pear, ripe] = await changesTo('items');
      const [berlin, paris] = await changesTo('customer');

      expect(await seam.agent.call('diff', { store: 'cart', from: created.id, to: pear!.id })).toEqual({
        store: 'cart#1',
        diff: [
          {
            op: 'replace',
            path: 'items',
            before: [],
            after: [
              { name: 'apple', price: 3, tags: { $type: 'Set', values: ['fruit'] } },
              { name: 'pear', price: 4, tags: { $type: 'Set', values: [] } },
            ],
          },
          { op: 'replace', path: 'total', before: 0, after: 3 },
        ],
      });
      expect(await seam.agent.call('diff', { store: 'cart', from: berlin!.id, to: paris!.id })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'replace', path: 'customer.address.city', before: 'Berlin', after: 'Paris' }],
      });
      expect(await seam.agent.call('diff', { store: 'cart', from: ripe!.id, to: pear!.id, path: 'items[1]' })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'replace', path: 'items[1].tags.values', before: ['ripe'], after: [] }],
      });
    });

    it('limits the diff to a path and what is inside it', async () => {
      const created = (await seam.entries()).find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const [berlin, , clear, rome] = await changesTo('customer');
      const [placed] = await changesTo('placedAt');

      expect(await seam.agent.call('diff', { store: 'cart', from: berlin!.id, to: rome!.id, path: 'customer' })).toEqual({
        store: 'cart#1',
        diff: [
          { op: 'replace', path: 'customer.address.city', before: 'Berlin', after: 'Rome' },
          { op: 'replace', path: 'customer.address.zip', before: '10115', after: '00118' },
        ],
      });
      expect(await seam.agent.call('diff', { store: 'cart', from: created.id, to: placed!.id, path: 'total' })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'replace', path: 'total', before: 0, after: { $type: 'Number', value: 'NaN' } }],
      });
      expect(await seam.agent.call('diff', { store: 'cart', from: clear!.id, to: rome!.id, path: 'customer.address' })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'add', path: 'customer.address', after: { city: 'Rome', zip: '00118' } }],
      });
      expect(await seam.agent.call('diff', { store: 'cart', from: berlin!.id, to: clear!.id, path: 'customer.name' })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'remove', path: 'customer.name', before: 'Ada' }],
      });
      expect(await seam.agent.callError('diff', { store: 'cart', from: created.id, to: clear!.id, path: 'customer.name' })).toContain(
        'cart#1 has no value at customer.name',
      );
    });

    it('compares with the current state when to is left out', async () => {
      const [seven] = (await changesTo('shipping')).slice(-2);

      expect(await seam.agent.call('diff', { store: 'cart', from: seven!.id })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'replace', path: 'shipping', before: 7, after: 0 }],
      });
      const [write] = await seam.changes('note#1');
      expect(await seam.agent.call('diff', { store: 'note#1', from: write!.id })).toEqual({ store: 'note#1', diff: [] });
    });

    it('refuses an instance that did not exist at an entry, with get_state\'s errors', async () => {
      const [first] = await seam.changes('note#1');
      const [second] = await seam.changes('note#2');

      expect(await seam.agent.callError('diff', { store: 'note#2', from: first!.id, to: second!.id })).toBe(
        await seam.agent.callError('get_state', { store: 'note#2', at: first!.id }),
      );
      expect(await seam.agent.callError('diff', { store: 'basket', from: first!.id })).toBe(
        await seam.agent.callError('get_state', { store: 'basket', at: first!.id }),
      );
      expect(await seam.agent.call('diff', { store: 'note', from: first!.id })).toMatchObject({ fromStore: 'note#1', toStore: 'note#2' });
      const entries = await seam.entries();
      const created = entries.find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const newest = entries.at(-1)!.id;
      expect(await seam.agent.callError('diff', { store: 'cart', from: created.id, to: newest + 1 })).toBe(
        await seam.agent.callError('get_state', { store: 'cart', at: newest + 1 }),
      );
    });
  });

  describe('on a capped log', () => {
    const seam = useSeamThree('capped');

    it('refuses an entry from before the state is known, with get_state\'s error', async () => {
      const all = await seam.entries();
      const oldest = all[0]!;
      const newest = all.at(-1)!;
      const dropped = oldest.id - 2;

      expect(await seam.agent.callError('diff', { store: 'cart', from: dropped })).toBe(
        await seam.agent.callError('get_state', { store: 'cart', at: dropped }),
      );
      expect(await seam.agent.callError('diff', { store: 'cart', from: newest.id, to: dropped })).toBe(
        await seam.agent.callError('get_state', { store: 'cart', at: dropped }),
      );
      expect(await seam.agent.call('diff', { store: 'cart', from: oldest.id, to: newest.id, path: 'items[0].name' })).toEqual({
        store: 'cart#1',
        diff: [],
      });
    });
  });
});
