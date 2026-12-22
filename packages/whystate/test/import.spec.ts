import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFixture, useSeamThree } from './harness.ts';

describe('importing an export', () => {
  describe('of the shop fixture', () => {
    const seam = useSeamThree('shop');

    it('lists every store instance, the destroyed one too, in the session tools default to', async () => {
      expect(await seam.agent.call('list_sessions')).toMatchObject([{ id: seam.session, imported: true, default: true }]);
      const stores = await seam.agent.call('list_stores', { includeDestroyed: true });
      expect(stores).toEqual([
        expect.objectContaining({ id: 'cart#1', name: 'cart', destroyedAt: null }),
        expect.objectContaining({ id: 'note#1', name: 'note', destroyedAt: expect.any(String) }),
        expect.objectContaining({ id: 'note#2', name: 'note', destroyedAt: null }),
      ]);
      for (const store of stores as object[]) {
        expect(store).not.toHaveProperty('instance');
        expect(store).not.toHaveProperty('alive');
      }
    });

    it('carries a causedBy label in a chain, and finds the change by it', async () => {
      const [pinned] = await seam.entries({ cause: 'pin shortcut' });
      expect(pinned).toMatchObject({ kind: 'change', store: 'note#2', cause: { confidence: 'exact', chain: 'pin shortcut > note.pin' } });
      expect(await seam.agent.call('get_entry', { id: pinned!.id })).toMatchObject({
        cause: { calls: [{ label: 'pin shortcut' }, { store: 'note#2', method: 'pin', args: [] }] },
      });
    });
  });

  describe('of a session exported again', () => {
    const seam = useSeamThree('shop');

    it('reads the file export_session writes, which holds no indentation', async () => {
      const path = join(dirname(seam.file('shop.whystate.json', '')), 'again.whystate.json');
      await seam.agent.call('export_session', { path });

      const text = readFileSync(path, 'utf8');
      expect(text).toBe(`${JSON.stringify(JSON.parse(text))}\n`);

      const entries = await seam.entries();
      const { session } = (await seam.agent.call('import_session', { path })) as { session: string };
      expect(await seam.agent.call('list_entries', { session, limit: 1000 })).toMatchObject({ entries });
    });

    it('keeps saying that a change was made without a patchState', async () => {
      const shop = readFixture('shop');
      const entries = shop['entries'] as Record<string, unknown>[];
      const last = entries.at(-1)!;
      const linked = { ...last, cause: { confidence: 'unknown', withoutPatchState: true }, stack: '' };
      const recorded = seam.file('linked.whystate.json', JSON.stringify({ ...shop, entries: [...entries.slice(0, -1), linked] }));
      const { session } = (await seam.agent.call('import_session', { path: recorded })) as { session: string };
      const path = join(dirname(recorded), 'linked-again.whystate.json');
      await seam.agent.call('export_session', { path, session });
      const again = (await seam.agent.call('import_session', { path })) as { session: string };

      expect(await seam.agent.call('get_entry', { id: last['id'], session: again.session })).toMatchObject({
        cause: { confidence: 'unknown', reason: expect.stringContaining('without a patchState') },
      });
    });
  });

  describe('of a capped log', () => {
    const seam = useSeamThree('capped');

    it('answers get_state with `at` at the oldest entry still in the log', async () => {
      const entries = await seam.entries();
      const [oldest] = entries;
      expect(entries).not.toContainEqual(expect.objectContaining({ kind: 'created' }));
      expect(oldest).toMatchObject({ kind: 'change', store: 'cart#1', paths: ['items[1]'] });

      expect(await seam.agent.call('get_state', { store: 'cart', at: oldest!.id })).toMatchObject({
        items: [
          { name: 'apple', price: 3 },
          { name: 'pear', price: 4 },
        ],
        total: 3,
      });
    });
  });

  describe('with changes into an own __proto__ key', () => {
    const seam = useSeamThree();

    it('imports a change that adds the key and one that replaces a value in it', async () => {
      const shop = readFixture('shop');
      const entries = shop['entries'] as Record<string, unknown>[];
      const session = shop['session'] as Record<string, unknown>;
      const last = entries.at(-1)!;
      const store = (shop['instances'] as Record<string, unknown>[])[last['store'] as number]!;
      const nextId = (session['lastEntryId'] as number) + 1;
      const added = { ...last, patch: [{ op: 'add', path: '/__proto__', value: { x: 1 } }] };
      const replaced = { ...last, id: nextId, patch: [{ op: 'replace', path: '/__proto__/x', value: 2 }] };
      const path = seam.file('own-proto.whystate.json', JSON.stringify({
        ...shop,
        session: { ...session, lastEntryId: nextId },
        entries: [...entries.slice(0, -1), added, replaced],
      }));

      await seam.agent.call('import_session', { path });

      const value = await seam.agent.call('get_state', { store: store['name'] as string, path: '__proto__.x' });
      expect(JSON.stringify(value)).toBe('2');
    });

    it('refuses a change whose patch goes through a __proto__ key the state does not hold', async () => {
      const shop = readFixture('shop');
      const entries = shop['entries'] as Record<string, unknown>[];
      const last = entries.at(-1)!;
      const through = { ...last, patch: [{ op: 'add', path: '/__proto__/x', value: 1 }] };
      const path = seam.file('proto-through.whystate.json', JSON.stringify({
        ...shop,
        entries: [...entries.slice(0, -1), through],
      }));

      expect(await seam.agent.callError('import_session', { path })).toContain(`the patch of change #${last['id']} does not apply`);
      expect(await seam.agent.call('list_sessions')).toEqual([]);
    });
  });

  describe('that is refused', () => {
    const seam = useSeamThree();

    it('refuses an export in another export format version, naming both versions', async () => {
      const fixture = readFixture('shop');
      const version = fixture['formatVersion'] as number;
      const path = seam.file('future.whystate.json', JSON.stringify({ ...fixture, formatVersion: version + 1 }));

      const error = await seam.agent.callError('import_session', { path });

      expect(error).toContain(`export format version ${version + 1}`);
      expect(error).toContain(`reads only export format version ${version}`);
      expect(await seam.agent.call('list_sessions')).toEqual([]);
    });

    it('refuses a file that is not an export', async () => {
      const json = seam.file('package.json', JSON.stringify({ name: 'some-app' }));
      const text = seam.file('notes.txt', 'not json');

      expect(await seam.agent.callError('import_session', { path: json })).toContain('not a whystate export');
      expect(await seam.agent.callError('import_session', { path: text })).toContain('not a whystate export');
      expect(await seam.agent.call('list_sessions')).toEqual([]);
    });

    it('refuses an export that lists store instances but holds no entries', async () => {
      const path = seam.file('empty.whystate.json', JSON.stringify({ ...readFixture('shop'), entries: [] }));

      expect(await seam.agent.callError('import_session', { path })).toContain('lists store instances but holds no entries');
      expect(await seam.agent.call('list_sessions')).toEqual([]);
    });

    it("refuses an instance whose base is newer than its entries still in the log", async () => {
      const shop = readFixture('shop');
      const [cart, ...others] = shop['instances'] as { baseEntry: number; createdEntry: number }[];
      const moved = { ...shop, instances: [{ ...cart!, baseEntry: cart!.createdEntry + 1 }, ...others] };
      const path = seam.file('moved.whystate.json', JSON.stringify(moved));

      expect(await seam.agent.callError('import_session', { path })).toContain(`entry #${cart!.createdEntry} is older than its instance's base`);
      expect(await seam.agent.call('list_sessions')).toEqual([]);
    });

    it('refuses an unknown cause whose mark for a change without a patchState is not true', async () => {
      const shop = readFixture('shop');
      const entries = shop['entries'] as Record<string, unknown>[];
      const last = entries.at(-1)!;
      const marked = { ...last, cause: { confidence: 'unknown', withoutPatchState: 'yes' } };
      const path = seam.file('marked.whystate.json', JSON.stringify({ ...shop, entries: [...entries.slice(0, -1), marked] }));

      expect(await seam.agent.callError('import_session', { path })).toContain(`change #${last['id']} is malformed`);
      expect(await seam.agent.call('list_sessions')).toEqual([]);
    });

    it('refuses a cause link with no kind, an unknown kind, or without the fields of its kind', async () => {
      const shop = readFixture('shop');
      const entries = shop['entries'] as { id: number; kind: string; cause?: { calls: unknown[] } }[];
      const index = entries.findIndex((entry) => entry.kind === 'change');
      const change = entries[index]!;
      const links = {
        untagged: { event: '[Order] placed' },
        unknown: { kind: 'timer', label: 'tick' },
        method: { kind: 'method', event: '[Order] placed' },
        event: { kind: 'event', label: 'tick' },
        label: { kind: 'label', storeId: 'cart#1', method: 'clear', args: [] },
      };

      for (const [name, link] of Object.entries(links)) {
        const changed = entries.map((entry, position) =>
          position === index ? { ...change, cause: { ...change.cause!, calls: [link] } } : entry,
        );
        const path = seam.file(`${name}.whystate.json`, JSON.stringify({ ...shop, entries: changed }));
        expect(await seam.agent.callError('import_session', { path }), name).toContain(`change #${change.id} is malformed`);
      }
      expect(await seam.agent.call('list_sessions')).toEqual([]);
    });

    it('refuses entry ids that repeat or go backwards', async () => {
      const shop = readFixture('shop');
      const entries = shop['entries'] as { id: number }[];
      const repeated = entries.map((entry, index) => (index === 3 ? { ...entry, id: entries[2]!.id } : entry));
      const backwards = entries.map((entry, index) => (index === 3 ? { ...entry, id: entries[1]!.id } : entry));

      for (const [name, changed] of [['repeated', repeated], ['backwards', backwards]] as const) {
        const path = seam.file(`${name}.whystate.json`, JSON.stringify({ ...shop, entries: changed }));
        expect(await seam.agent.callError('import_session', { path })).toContain(`entry 3 must have a time and an id above #${entries[2]!.id}`);
      }
      expect(await seam.agent.call('list_sessions')).toEqual([]);
    });

    describe('a change whose patch names an array element or object key that is not there', () => {
      const withPearOperation = (operation: object) => {
        const shop = readFixture('shop');
        const entries = shop['entries'] as { id: number; kind: string; patch?: { op: string; path: string }[] }[];
        const pear = entries.find((entry) => entry.kind === 'change' && entry.patch?.[0]?.path === '/items/1');
        if (!pear) throw new Error('The shop fixture no longer adds the pear at /items/1');
        return { shop: { ...shop, entries: entries.map((entry) => (entry === pear ? { ...entry, patch: [operation] } : entry)) }, pear };
      };
      const value = { name: 'pear', price: 4, tags: { $type: 'Set', values: [] } };

      it.each([
        ['adds at an index that is not a number', { op: 'add', path: '/items/x', value }],
        ['adds at an index with a leading zero', { op: 'add', path: '/items/01', value }],
        ['adds past the end of the array', { op: 'add', path: '/items/2', value }],
        ['removes at an index that is not a number', { op: 'remove', path: '/items/x' }],
        ['removes past the end of the array', { op: 'remove', path: '/items/1' }],
        ['removes at `-`', { op: 'remove', path: '/items/-' }],
        ['replaces at an index that is not a number', { op: 'replace', path: '/items/x', value }],
        ['replaces past the end of the array', { op: 'replace', path: '/items/1', value }],
        ['removes a key the state lacks', { op: 'remove', path: '/nothere' }],
        ['replaces a key the state lacks', { op: 'replace', path: '/nothere', value }],
        ['removes a key an object in the state lacks', { op: 'remove', path: '/items/0/nothere' }],
        ['removes a key the state only inherits', { op: 'remove', path: '/constructor' }],
        ['replaces a key the state only inherits', { op: 'replace', path: '/__proto__', value }],
      ])('refuses one that %s', async (_, operation) => {
        const { shop, pear } = withPearOperation(operation);
        const path = seam.file('malformed.whystate.json', JSON.stringify(shop));

        expect(await seam.agent.callError('import_session', { path })).toContain(`the patch of change #${pear.id} does not apply`);
        expect(await seam.agent.call('list_sessions')).toEqual([]);
      });

      it('imports one that adds at `-`, the end of the array', async () => {
        const { shop } = withPearOperation({ op: 'add', path: '/items/-', value });
        const path = seam.file('appended.whystate.json', JSON.stringify(shop));

        await seam.agent.call('import_session', { path });

        expect(await seam.agent.call('get_state', { store: 'cart' })).toMatchObject({ items: [{ name: 'apple' }, { name: 'pear' }] });
      });
    });

    describe('a change that carries a state snapshot', () => {
      const withPearPatch = (patch: object[]) => {
        const capped = readFixture('capped');
        const entries = capped['entries'] as { id: number; kind: string; patch?: { op: string; path: string }[]; state?: unknown }[];
        const pear = entries.find((entry) => entry.kind === 'change' && entry.state !== undefined && entry.patch?.[0]?.path === '/items/1');
        if (!pear) throw new Error('The capped fixture no longer adds the pear at /items/1 with a snapshot');
        return { capped: { ...capped, entries: entries.map((entry) => (entry === pear ? { ...entry, patch } : entry)) }, pear };
      };

      it.each([
        ['removes at an index that is not a number', [{ op: 'remove', path: '/items/x' }]],
        ['removes a key the state lacks', [{ op: 'remove', path: '/nothere' }]],
        ['names a path below a key the state lacks', [{ op: 'add', path: '/missing/key', value: 1 }]],
      ])('refuses one whose patch %s', async (_, patch) => {
        const { capped, pear } = withPearPatch(patch);
        const path = seam.file('malformed.whystate.json', JSON.stringify(capped));

        expect(await seam.agent.callError('import_session', { path })).toContain(`the patch of change #${pear.id} does not apply`);
        expect(await seam.agent.call('list_sessions')).toEqual([]);
      });
    });
  });
});
