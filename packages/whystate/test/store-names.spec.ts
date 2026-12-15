import { describe, expect, it } from 'vitest';
import { useSeamThree, type Entry } from './harness.ts';

// A store name follows the store's instances across reloads, as one history (#232).
describe('a store name', () => {
  const seam = useSeamThree('reloads');

  /** The log's entries, matched by kind and store, in order. */
  async function matched() {
    const entries = await seam.entries();
    const one = (kind: string, store?: string, from = 0): Entry =>
      entries.find((entry, index) => index >= from && entry.kind === kind && (store === undefined || entry.store === store))!;
    const firstCreated = one('created', 'settings#1');
    const [day, open] = entries.filter((entry) => entry.kind === 'change' && entry.store === 'settings#1');
    const reload = one('reload');
    const secondCreated = one('created', 'settings#2');
    const dusk = one('change', 'settings#2');
    return { firstCreated, day: day!, open: open!, reload, secondCreated, dusk };
  }

  it('in path_history follows each instance in order: its creation, then its changes', async () => {
    const { firstCreated, day, secondCreated, dusk } = await matched();

    expect(await seam.agent.call('path_history', { store: 'settings', path: 'theme' })).toEqual({
      total: 4,
      items: [
        { id: firstCreated.id, kind: 'created', time: firstCreated.time, value: 'night' },
        { id: day.id, kind: 'change', time: day.time, value: 'day', cause: { confidence: 'exact', chain: 'settings.setTheme' } },
        { id: secondCreated.id, kind: 'created', time: secondCreated.time, value: 'day' },
        { id: dusk.id, kind: 'change', time: dusk.time, value: 'dusk', cause: { confidence: 'exact', chain: 'settings.setTheme' } },
      ],
    });
    // since and limit page across the instances.
    expect(await seam.agent.call('path_history', { store: 'settings', path: 'theme', since: day.id, limit: 1 })).toEqual({
      total: 2,
      items: [{ id: secondCreated.id, kind: 'created', time: secondCreated.time, value: 'day' }],
    });
    // An instance id still means that instance alone.
    expect(await seam.agent.call('path_history', { store: 'settings#2', path: 'theme' })).toMatchObject({
      total: 2,
      items: [{ id: secondCreated.id, kind: 'created' }, { id: dusk.id, kind: 'change' }],
    });
  });

  it('in find_first finds the change from before the reload, not the restored value', async () => {
    const { day } = await matched();

    // since: 0 is the start of the log, not an entry id.
    // eslint-disable-next-line no-restricted-syntax
    expect(await seam.agent.call('find_first', { store: 'settings', path: 'theme', equals: 'day', since: 0 })).toEqual({
      found: 'change',
      equals: 'day',
      id: day.id,
      time: day.time,
      value: 'day',
      cause: { confidence: 'exact', chain: 'settings.setTheme' },
    });
  });

  it('in find_first answers created for a value a later instance started with', async () => {
    const { open, secondCreated } = await matched();

    expect(await seam.agent.call('find_first', { store: 'settings', path: 'panel', equals: 'closed', since: open.id })).toEqual({
      found: 'created',
      equals: 'closed',
      id: secondCreated.id,
      time: secondCreated.time,
      value: 'closed',
    });
    // At the start of the search it is still already true.
    expect(await seam.agent.call('find_first', { store: 'settings', path: 'panel', equals: 'closed' })).toMatchObject({
      found: 'already true',
      from: 'created',
    });
  });

  it('is refused by path_history and find_first when two instances were alive at once, listing their ids', async () => {
    for (const [tool, args] of [
      ['path_history', { store: 'note', path: 'text' }],
      ['find_first', { store: 'note', path: 'text', equals: 'ring twice' }],
    ] as const) {
      const error = await seam.agent.callError(tool, args);
      expect(error, tool).toContain('note#1');
      expect(error, tool).toContain('note#2');
    }
    const [ring] = await seam.changes('note#1');
    expect(await seam.agent.call('find_first', { store: 'note#1', path: 'text', equals: 'ring twice' })).toMatchObject({
      found: 'change',
      id: ring!.id,
    });
    expect(await seam.agent.call('path_history', { store: 'note#2', path: 'text' })).toMatchObject({
      items: [{ kind: 'created', value: '' }, { kind: 'change', value: 'leave at the door' }],
    });
  });

  it('in diff compares states of different instances, naming each', async () => {
    const { open } = await matched();

    expect(await seam.agent.call('diff', { store: 'settings', from: open.id })).toEqual({
      fromStore: 'settings#1',
      toStore: 'settings#2',
      diff: [
        { op: 'replace', path: 'theme', before: 'day', after: 'dusk' },
        { op: 'replace', path: 'panel', before: 'open', after: 'closed' },
      ],
    });
  });

  it('in get_state gives the last instance\'s final state when none is alive', async () => {
    expect(await seam.agent.call('get_state', { store: 'note' })).toEqual({ text: 'leave at the door', pinned: false });
  });

  it('in get_state gives the instance alive at at, or now', async () => {
    const { reload } = await matched();

    expect(await seam.agent.call('get_state', { store: 'settings', path: 'panel', at: reload.id })).toBe('open');
    expect(await seam.agent.call('get_state', { store: 'settings', path: 'theme' })).toBe('dusk');
  });
});

describe('list_stores', () => {
  const seam = useSeamThree('reloads');

  it('lists the live instances, and the destroyed ones too with includeDestroyed', async () => {
    expect(await seam.agent.call('list_stores')).toEqual([expect.objectContaining({ id: 'settings#2', destroyedAt: null })]);
    expect(await seam.agent.call('list_stores', { includeDestroyed: true })).toEqual([
      expect.objectContaining({ id: 'settings#1', destroyedAt: expect.any(String) }),
      expect.objectContaining({ id: 'note#1', destroyedAt: expect.any(String) }),
      expect.objectContaining({ id: 'note#2', destroyedAt: expect.any(String) }),
      expect.objectContaining({ id: 'settings#2', destroyedAt: null }),
    ]);
  });
});
