import { describe, expect, it } from 'vitest';
import { useSeamThree } from './harness.ts';

interface Entry {
  id: number;
  kind: string;
  store?: string;
  time: string;
  paths?: string[];
}

describe('diff', () => {
  describe('on the shop fixture', () => {
    const seam = useSeamThree('shop');

    /** The changes of cart#1 that touched `path`, oldest first, to take ids from. */
    const changesTo = async (path: string) => (await seam.agent.call('list_changes', { store: 'cart#1', path, limit: 1000 })) as Entry[];
    /** Every entry of the log, oldest first. */
    const log = async () => (await seam.agent.call('list_changes', { limit: 1000 })) as Entry[];

    it('gives an empty diff when nothing in the instance changed', async () => {
      const [, seven] = await changesTo('total');
      const notes = ((await seam.agent.call('list_changes', { store: 'note' })) as Entry[]).filter((entry) => entry.kind === 'change');

      expect(await seam.agent.call('diff', { store: 'cart', at1: seven!.id, at2: seven!.id })).toEqual({ store: 'cart#1', diff: [] });
      // Other instances changed in between, cart#1 did not.
      expect(await seam.agent.call('diff', { store: 'cart', at1: notes[0]!.id, at2: notes.at(-1)!.id })).toEqual({ store: 'cart#1', diff: [] });
    });

    it('gives each changed path with its value before and after, nested values and whole arrays', async () => {
      const created = (await log()).find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const [, pear, ripe] = await changesTo('items');
      const [berlin, paris] = await changesTo('customer');

      expect(await seam.agent.call('diff', { store: 'cart', at1: created.id, at2: pear!.id })).toEqual({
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
      expect(await seam.agent.call('diff', { store: 'cart', at1: berlin!.id, at2: paris!.id })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'replace', path: 'customer.address.city', before: 'Berlin', after: 'Paris' }],
      });
      // Backwards: before is the value at at1, after the value at at2.
      expect(await seam.agent.call('diff', { store: 'cart', at1: ripe!.id, at2: pear!.id, path: 'items[1]' })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'replace', path: 'items[1].tags.values', before: ['ripe'], after: [] }],
      });
    });

    it('limits the diff to a path and what is inside it', async () => {
      const created = (await log()).find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const [berlin, , clear, rome] = await changesTo('customer');
      const [placed] = await changesTo('placedAt');

      expect(await seam.agent.call('diff', { store: 'cart', at1: berlin!.id, at2: rome!.id, path: 'customer' })).toEqual({
        store: 'cart#1',
        diff: [
          { op: 'replace', path: 'customer.address.city', before: 'Berlin', after: 'Rome' },
          { op: 'replace', path: 'customer.address.zip', before: '10115', after: '00118' },
        ],
      });
      expect(await seam.agent.call('diff', { store: 'cart', at1: created.id, at2: placed!.id, path: 'total' })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'replace', path: 'total', before: 0, after: { $type: 'Number', value: 'NaN' } }],
      });
      // Where the path has no value at one end (below a null), it was added or removed.
      expect(await seam.agent.call('diff', { store: 'cart', at1: clear!.id, at2: rome!.id, path: 'customer.address' })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'add', path: 'customer.address', after: { city: 'Rome', zip: '00118' } }],
      });
      expect(await seam.agent.call('diff', { store: 'cart', at1: berlin!.id, at2: clear!.id, path: 'customer.name' })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'remove', path: 'customer.name', before: 'Ada' }],
      });
      expect(await seam.agent.callError('diff', { store: 'cart', at1: created.id, at2: clear!.id, path: 'customer.name' })).toContain(
        'cart#1 has no value at customer.name',
      );
    });

    it('compares with the current state when at2 is left out', async () => {
      const [seven] = (await changesTo('shipping')).slice(-2);

      expect(await seam.agent.call('diff', { store: 'cart', at1: seven!.id })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'replace', path: 'shipping', before: 7, after: 0 }],
      });
      // A destroyed instance's current state is its state when it was destroyed.
      const [write] = ((await seam.agent.call('list_changes', { store: 'note#1' })) as Entry[]).filter((entry) => entry.kind === 'change');
      expect(await seam.agent.call('diff', { store: 'note#1', at1: write!.id })).toEqual({ store: 'note#1', diff: [] });
    });

    it('refuses an instance that did not exist at an entry, with get_state\'s errors', async () => {
      const [first] = ((await seam.agent.call('list_changes', { store: 'note#1' })) as Entry[]).filter((entry) => entry.kind === 'change');
      const [second] = ((await seam.agent.call('list_changes', { store: 'note#2' })) as Entry[]).filter((entry) => entry.kind === 'change');

      expect(await seam.agent.callError('diff', { store: 'note#2', at1: first!.id, at2: second!.id })).toBe(
        await seam.agent.callError('get_state', { store: 'note#2', at: first!.id }),
      );
      expect(await seam.agent.callError('diff', { store: 'basket', at1: first!.id })).toBe(
        await seam.agent.callError('get_state', { store: 'basket', at: first!.id }),
      );
      // A name that picks a different instance at each end is refused: diff compares one instance.
      expect(await seam.agent.callError('diff', { store: 'note', at1: first!.id })).toContain('note#1');
      expect(await seam.agent.callError('diff', { store: 'note', at1: first!.id })).toContain('note#2');
      const entries = await log();
      const created = entries.find((entry) => entry.kind === 'created' && entry.store === 'cart#1')!;
      const newest = entries.at(-1)!.id;
      expect(await seam.agent.callError('diff', { store: 'cart', at1: created.id, at2: newest + 1 })).toBe(
        await seam.agent.callError('get_state', { store: 'cart', at: newest + 1 }),
      );
    });
  });

  describe('on a capped log', () => {
    const seam = useSeamThree('capped');

    it('refuses an entry dropped from the log, with get_state\'s error', async () => {
      const all = (await seam.agent.call('list_changes', { limit: 1000 })) as Entry[];
      const oldest = all[0]!;
      const newest = all.at(-1)!;
      const dropped = oldest.id - 1;

      expect(await seam.agent.callError('diff', { store: 'cart', at1: dropped })).toBe(
        await seam.agent.callError('get_state', { store: 'cart', at: dropped }),
      );
      expect(await seam.agent.callError('diff', { store: 'cart', at1: newest.id, at2: dropped })).toBe(
        await seam.agent.callError('get_state', { store: 'cart', at: dropped }),
      );
      // The oldest entry still in the log can be diffed.
      expect(await seam.agent.call('diff', { store: 'cart', at1: oldest.id, at2: newest.id, path: 'items[0].name' })).toEqual({
        store: 'cart#1',
        diff: [],
      });
    });
  });
});
