import { describe, expect, it } from 'vitest';
import { readFixture, useSeamThree } from './harness.ts';

interface Gap {
  firstDropped: number;
  id: number;
  dropped: number;
  time: number;
  patch: unknown[];
}

interface Document {
  instances: Record<string, unknown>[];
  entries: { id: number; kind: string }[];
}

interface Item {
  id: number;
  kind: string;
  time: string;
  value: unknown;
}

describe('a store that lost changes from between those it kept', () => {
  const seam = useSeamThree('gaps');

  async function rareChanges() {
    const [draft, final] = await seam.changes('catalog', 'notes');
    const [load] = await seam.changes('catalog', 'products');
    const [tick] = await seam.changes('catalog', 'ticks');
    return { draft: draft!.id, load: load!.id, final: final!.id, tick: tick!.id };
  }

  it('has a known state before and after the dropped changes', async () => {
    const { draft, load, final, tick } = await rareChanges();
    const ticksAt = (at: number) => seam.agent.call('get_state', { store: 'catalog', path: 'ticks', at });

    expect([await ticksAt(draft), await ticksAt(load - 1), await ticksAt(load)]).toEqual([0, 6, 6]);
    expect([await ticksAt(final - 1), await ticksAt(final)]).toEqual([12, 12]);
    expect([await ticksAt(tick - 1), await ticksAt(tick)]).toEqual([14, 15]);
    expect(await seam.agent.call('diff', { store: 'catalog', from: draft, to: load - 1 })).toEqual({
      store: 'catalog#1',
      diff: [{ op: 'replace', path: 'ticks', before: 0, after: 6 }],
    });
  });

  it('refuses a point among them, naming the ids on either side', async () => {
    const { draft, load } = await rareChanges();

    const error = await seam.agent.callError('get_state', { store: 'catalog', at: draft + 1 });

    expect(error).toContain('catalog#1');
    expect(error).toContain(`Pass #${draft} for the state before them, or #${load - 1} for the state after`);
    expect(await seam.agent.callError('get_state', { store: 'catalog', at: load - 2 })).toContain(`Pass #${draft} `);
    expect(await seam.agent.callError('diff', { store: 'catalog', from: draft + 1 })).toBe(error);
    expect(await seam.agent.callError('diff', { store: 'catalog', from: draft, to: draft + 1 })).toBe(error);
  });

  it('shows them in path_history, as one item where the value stayed the same', async () => {
    const { draft, load, final, tick } = await rareChanges();

    const ticks = (await seam.agent.call('path_history', { store: 'catalog', path: 'ticks', since: 0, limit: 5 })) as { items: Item[] };
    expect(ticks.items).toMatchObject([
      { kind: 'created', value: 0 },
      { id: load - 1, kind: 'dropped changes', firstDropped: draft + 1, dropped: 6, value: 6 },
      { id: final - 1, kind: 'dropped changes', firstDropped: load + 1, dropped: 6, value: 12 },
      { id: tick - 1, kind: 'dropped changes', firstDropped: final + 1, dropped: 2, value: 14 },
      { id: tick, kind: 'change', value: 15 },
    ]);
    const notes = (await seam.agent.call('path_history', { store: 'catalog', path: 'notes' })) as { items: Item[] };
    expect(notes.items).toMatchObject([
      { kind: 'created', value: '' },
      { id: draft, kind: 'change', value: 'draft' },
      { id: final - 1, kind: 'dropped changes', firstDropped: draft + 1, dropped: 12, value: 'draft' },
      { id: final, kind: 'change', value: 'final' },
      { id: tick - 1, kind: 'dropped changes', firstDropped: final + 1, dropped: 2, value: 'final' },
    ]);
  });

  describe('in find_first', () => {
    const findFirst = (path: string, equals: unknown, since?: number | string) =>
      seam.agent.call('find_first', { store: 'catalog', path, equals, ...(since === undefined ? {} : { since }) });

    it('answers with the dropped changes that left the value there', async () => {
      const { load, final } = await rareChanges();

      const found = (await findFirst('ticks', 12)) as object;

      expect(found).toMatchObject({
        found: 'among dropped changes',
        firstDropped: load + 1,
        id: final - 1,
        dropped: 6,
        value: 12,
        untestedDroppedChanges: 10,
      });
      expect(found).not.toHaveProperty('cause');
    });

    it('says how many dropped changes it could not test', async () => {
      const { draft, final } = await rareChanges();

      expect(await findFirst('notes', 'final')).toMatchObject({ found: 'change', id: final, untestedDroppedChanges: 10 });
      expect(await findFirst('ticks', 3)).toMatchObject({ found: 'none', untestedDroppedChanges: 11 });
      expect(await findFirst('notes', 'draft')).not.toHaveProperty('untestedDroppedChanges');
      expect(await findFirst('notes', 'draft', draft)).toMatchObject({ found: 'already true', id: draft, from: 'since' });
    });

    it('starts where the state is known: at the last dropped change, or before the first', async () => {
      const { draft, load } = await rareChanges();

      expect(await findFirst('ticks', 6, load - 1)).toMatchObject({ found: 'already true', id: load - 1, from: 'since', value: 6 });
      expect(await findFirst('ticks', 0, draft + 2)).toMatchObject({ found: 'already true', id: draft, from: 'since', value: 0 });
      expect(await findFirst('ticks', 6, draft + 2)).toMatchObject({ found: 'among dropped changes', id: load - 1 });
    });

    it('starts at a time by the last change dropped before it', async () => {
      const { load } = await rareChanges();
      const { items } = (await seam.agent.call('path_history', { store: 'catalog', path: 'ticks' })) as { items: Item[] };
      const { time } = items.find((item) => item.id === load - 1)!;
      const justAfter = new Date(Date.parse(time) + 1).toISOString();

      expect(await findFirst('ticks', 6, justAfter)).toMatchObject({ found: 'already true', id: load - 1, from: 'since' });
    });
  });

  it('answers the same after another export and import', async () => {
    const { load, final, tick } = await rareChanges();
    const answers = async (session?: string) => {
      const inSession = session === undefined ? {} : { session };
      return [
        await seam.agent.call('path_history', { store: 'catalog', path: 'ticks', ...inSession }),
        await seam.agent.call('get_state', { store: 'catalog', at: load - 1, ...inSession }),
        await seam.agent.call('get_state', { store: 'catalog', at: tick - 1, ...inSession }),
        await seam.agent.callError('get_state', { store: 'catalog', at: final - 2, ...inSession }),
      ];
    };
    const before = await answers();
    const { path } = (await seam.agent.call('export_session', { path: seam.file('unused.json', '').replace('unused', 'again') })) as { path: string };
    const { session } = (await seam.agent.call('import_session', { path })) as { session: string };

    expect(await answers(session)).toEqual(before);
  });

  describe('in a malformed export', () => {
    async function refusal(change: (gaps: Gap[], document: Document) => unknown[] | undefined) {
      const document = readFixture('gaps') as unknown as Document;
      const [catalog] = document.instances;
      const gaps = change(catalog!['gaps'] as Gap[], document);
      const path = seam.file('malformed.json', JSON.stringify({ ...document, instances: [{ ...catalog, gaps }] }));
      return seam.agent.callError('import_session', { path });
    }

    it.each([
      ['no list of gaps', () => undefined, 'instance 0 is malformed'],
      ['more changes dropped than there are ids', ([gap]: Gap[]) => [{ ...gap!, dropped: 100 }], 'instance 0 is malformed'],
      ['several changes dropped under one id', ([gap]: Gap[]) => [{ ...gap!, id: gap!.firstDropped }], 'instance 0 is malformed'],
      ['a time that is not one', ([gap]: Gap[]) => [{ ...gap!, time: 'noon' }], 'instance 0 is malformed'],
      ['a gap over a kept change', ([gap, next]: Gap[]) => [{ ...gap!, id: next!.id }], 'is not between two of its changes'],
      ['a gap before every kept change', ([gap]: Gap[]) => [{ ...gap!, firstDropped: 1 }], 'is not between two of its changes'],
      ['two gaps with no change between', ([gap]: Gap[]) => [{ ...gap!, id: 5, dropped: 2 }, { ...gap!, firstDropped: 6, dropped: 2 }], 'is not between two of its changes'],
      ['a gap past the newest entry', ([gap]: Gap[]) => [{ ...gap!, firstDropped: 100, id: 105 }], 'is after its instance was replaced'],
      ['a patch that does not apply', ([gap]: Gap[]) => [{ ...gap!, patch: [{ op: 'remove', path: '/nope' }] }], 'does not apply'],
    ])('refuses %s', async (_, change, reason) => {
      expect(await refusal(change)).toContain(reason);
    });

    it('refuses a gap that starts at an entry still in the log', async () => {
      const error = await refusal((gaps, { entries }) => {
        entries.splice(2, 0, { id: gaps[0]!.firstDropped, kind: 'reload', time: gaps[0]!.time } as Document['entries'][number]);
        return gaps;
      });

      expect(error).toContain('starts or ends at an entry still in the log');
    });
  });
});

describe('a store that lost whole instances from between those it kept', () => {
  const seam = useSeamThree();

  async function importWithoutSecond() {
    const document = readFixture('reloads') as unknown as Document;
    const [reload, destroyed] = document.entries.filter((entry) => entry.id >= document.entries.find(({ kind }) => kind === 'reload')!.id);
    const instances = document.instances.map((instance) =>
      instance['id'] === 'settings#2' ? { ...instance, id: 'settings#3', instance: 3 }
      : instance['id'] === 'settings#1' ? { ...instance, destroyedEntry: reload!.id }
      : instance,
    );
    const entries = document.entries.flatMap((entry) => (entry === reload ? [] : entry === destroyed ? [{ ...entry, id: reload!.id }] : [entry]));
    await seam.agent.call('import_session', { path: seam.file('instances.json', JSON.stringify({ ...document, instances, entries })) });
    const all = await seam.entries({ store: 'settings' });
    const ended = all.find((entry) => entry.kind === 'destroyed')!;
    const next = all.find((entry) => entry.store === 'settings#3')!;
    return { ended, next };
  }

  it('refuses a point between them, naming the ids on either side', async () => {
    const { ended, next } = await importWithoutSecond();

    const error = await seam.agent.callError('get_state', { store: 'settings', at: next.id - 1 });

    expect(next.id - 1).toBeGreaterThan(ended.id);
    expect(error).toContain('between settings#1 and settings#3');
    expect(error).toContain(`Pass #${ended.id} for the last state of settings#1, or #${next.id} for settings#3`);
    expect(await seam.agent.call('get_state', { store: 'settings', path: 'theme', at: ended.id })).toBe('day');
  });

  it('says so in path_history and find_first', async () => {
    const { next } = await importWithoutSecond();

    const { items } = (await seam.agent.call('path_history', { store: 'settings', path: 'theme' })) as { items: Item[] };
    expect(items.find((item) => item.id === next.id)).toMatchObject({ kind: 'created', instancesDroppedBefore: 1 });
    expect(await seam.agent.call('find_first', { store: 'settings', path: 'theme', equals: 'dusk' })).toMatchObject({
      found: 'change',
      untestedDroppedInstances: 1,
    });
  });
});
