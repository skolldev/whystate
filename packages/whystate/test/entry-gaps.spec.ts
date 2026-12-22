import { describe, expect, it } from 'vitest';
import { readFixture, useSeamThree } from './harness.ts';

interface ChangeInFull {
  diff: { path: string; before?: unknown; after?: unknown }[];
}

describe('an entry id with no entry, in at, from and to', () => {
  describe('on a log whose oldest entries were dropped', () => {
    const seam = useSeamThree('capped');

    it('gives the state before the oldest change, which its before values came from', async () => {
      const [oldest] = await seam.changes('cart');
      const { diff } = (await seam.agent.call('get_entry', { id: oldest!.id })) as ChangeInFull;
      const pear = { name: 'pear', price: 4, tags: { $type: 'Set', values: [] } };
      expect(diff).toEqual([{ op: 'add', path: 'items[1]', after: pear }]);

      const state = (await seam.agent.call('get_state', { store: 'cart', at: oldest!.id - 1 })) as { items: { name: string }[]; total: number };
      expect(state.items.map((item) => item.name)).toEqual(['apple']);
      expect(state.total).toBe(3);
      expect(await seam.agent.call('diff', { store: 'cart', from: oldest!.id - 1, to: oldest!.id })).toEqual({
        store: 'cart#1',
        diff,
      });
      expect(await seam.agent.call('diff', { store: 'cart', from: oldest!.id, to: oldest!.id - 1 })).toEqual({
        store: 'cart#1',
        diff: [{ op: 'remove', path: 'items[1]', before: pear }],
      });
    });

    it('is refused before the state is known, naming the oldest id that works', async () => {
      const [oldest] = await seam.entries();
      const tooOld = oldest!.id - 2;

      const error = await seam.agent.callError('get_state', { store: 'cart', at: tooOld });

      const works = Number(/Pass #(\d+) or later/.exec(error)?.[1]);
      expect(works).toBe(tooOld + 1);
      expect(error).toContain('cart#1');
      expect(error).toContain('are gone');
      expect(await seam.agent.call('get_state', { store: 'cart', path: 'total', at: works })).toBe(3);
      expect(await seam.agent.callError('diff', { store: 'cart', from: tooOld })).toBe(error);
      expect(await seam.agent.callError('diff', { store: 'cart', from: oldest!.id, to: tooOld })).toBe(error);
    });

    it('is refused by get_entry, which says the entry is gone and which ones are left', async () => {
      const [oldest] = await seam.entries();

      const error = await seam.agent.callError('get_entry', { id: oldest!.id - 1 });

      expect(error).toContain(`#${oldest!.id - 1} was dropped from the log`);
      expect(error).toContain('is gone');
      expect(error).toContain(`#${oldest!.id} or later`);
    });
  });

  describe('on a log with a gap between its entries', () => {
    const seam = useSeamThree();

    it('means the newest entry before it', async () => {
      const document = readFixture('reloads') as { entries: { kind: string }[] };
      const kept = document.entries.filter((entry) => entry.kind !== 'reload');
      const path = seam.file('gap.json', JSON.stringify({ ...document, entries: kept }));
      await seam.agent.call('import_session', { path });
      const entries = await seam.entries();
      const ids = new Set(entries.map((entry) => entry.id));
      const before = entries.find((entry) => !ids.has(entry.id + 1))!;
      expect(before).toMatchObject({ kind: 'destroyed', store: 'note#2' });

      expect(await seam.agent.call('get_state', { store: 'settings', at: before.id + 1 })).toEqual({ theme: 'day', panel: 'open' });
      expect(await seam.agent.call('get_state', { store: 'settings', at: before.id })).toEqual({ theme: 'day', panel: 'open' });
    });

    it('is refused by name when the store\'s instances then were dropped, naming the oldest id that works', async () => {
      const { instances, entries, ...document } = readFixture('reloads') as {
        instances: { id: string; createdEntry: number }[];
        entries: { id: number; store?: number }[];
      };
      const last = instances.at(-1)!;
      const kept = entries.filter((entry) => entry.store === instances.length - 1).map((entry) => ({ ...entry, store: 0 }));
      const path = seam.file('later.json', JSON.stringify({ ...document, instances: [last], stores: [0], entries: kept }));
      await seam.agent.call('import_session', { path });
      const [created] = await seam.entries();

      const error = await seam.agent.callError('get_state', { store: 'settings', at: created!.id - 1 });

      expect(error).toContain('are gone');
      expect(error).toContain(`Pass #${created!.id} or later`);
      expect(await seam.agent.call('get_state', { store: 'settings', at: created!.id })).toEqual({ theme: 'day', panel: 'closed' });
    });

    it('is refused by name with an id that works when the oldest instance left has lost its first changes too', async () => {
      const { instances, ...document } = readFixture('capped') as { instances: Record<string, unknown>[] };
      const [cart] = instances;
      const later = { ...cart, id: 'cart#2', instance: 2, createdEntry: 2 };
      const path = seam.file('trimmed.json', JSON.stringify({ ...document, instances: [later] }));
      await seam.agent.call('import_session', { path });
      const [oldest] = await seam.entries();

      const error = await seam.agent.callError('get_state', { store: 'cart', at: oldest!.id - 3 });

      const works = Number(/Pass #(\d+) or later/.exec(error)?.[1]);
      expect(await seam.agent.call('get_state', { store: 'cart', path: 'total', at: works })).toBe(3);
    });
  });
});
