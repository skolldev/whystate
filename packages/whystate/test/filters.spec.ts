import { describe, expect, it } from 'vitest';
import { ids, readFixture, useSeamThree, type Entry } from './harness.ts';

/** A list_entries result. */
interface Listed {
  total: number;
  entries: Entry[];
}

/** A change's cause confidence, as list_entries gives it. */
const confidenceOf = (entry: Entry) => (entry['cause'] as { confidence: string } | undefined)?.confidence;

describe('list_entries filters', () => {
  const seam = useSeamThree('shop');

  it('keeps only the changes whose cause has one of the confidence levels, alone and with store or since', async () => {
    const all = await seam.entries();
    const vague = all.filter((entry) => entry.kind === 'change' && ['likely', 'unknown'].includes(confidenceOf(entry)!));
    expect(new Set(vague.map(confidenceOf))).toEqual(new Set(['likely', 'unknown']));

    expect(ids(await seam.entries({ confidence: ['likely', 'unknown'] }))).toEqual(ids(vague));
    const exactNotes = all.filter((entry) => entry.store?.startsWith('note#') && confidenceOf(entry) === 'exact');
    expect(exactNotes.length).toBeGreaterThan(0);
    expect(ids(await seam.entries({ confidence: ['exact'], store: 'note' }))).toEqual(ids(exactNotes));
    expect(ids(await seam.entries({ confidence: ['unknown'], store: 'note' }))).toEqual([]);
    expect(ids(await seam.entries({ confidence: ['likely', 'unknown'], store: 'cart#1' }))).toEqual(ids(vague));
    expect(ids(await seam.entries({ confidence: ['likely', 'unknown'], since: vague[0]!.id }))).toEqual(ids(vague.slice(1)));
  });

  it('keeps only the entries of the kinds given, alone and with store or since', async () => {
    const all = await seam.entries();
    const lifecycle = all.filter((entry) => entry.kind === 'created' || entry.kind === 'destroyed');
    const notes = lifecycle.filter((entry) => entry.store!.startsWith('note#'));
    expect(notes.map((entry) => entry.kind)).toEqual(['created', 'destroyed', 'created']);

    expect(ids(await seam.entries({ kind: ['created', 'destroyed'] }))).toEqual(ids(lifecycle));
    expect(ids(await seam.entries({ kind: ['created', 'destroyed'], store: 'note' }))).toEqual(ids(notes));
    expect(ids(await seam.entries({ kind: ['created', 'destroyed'], since: notes[0]!.id }))).toEqual(ids(notes.slice(1)));
  });

  it('leaves out the entries of the stores excluded by name or id, alone and with store or since', async () => {
    const all = await seam.entries();
    const cart = all.filter((entry) => entry.store === 'cart#1');
    const note2 = all.filter((entry) => entry.store === 'note#2');
    expect(cart.length + note2.length).toBeLessThan(all.length);

    expect(ids(await seam.entries({ excludeStore: ['note'] }))).toEqual(ids(cart));
    expect(ids(await seam.entries({ excludeStore: ['note#1', 'cart'] }))).toEqual(ids(note2));
    expect(ids(await seam.entries({ excludeStore: ['note#1'], store: 'note' }))).toEqual(ids(note2));
    expect(ids(await seam.entries({ excludeStore: ['no such store'] }))).toEqual(ids(all));
    expect(ids(await seam.entries({ excludeStore: ['note'], since: cart.at(-2)!.id }))).toEqual(ids(cart.slice(-1)));
  });

  it('combines confidence, kind and excludeStore', async () => {
    const all = await seam.entries();
    const exactNotes = all.filter((entry) => entry.store?.startsWith('note#') && confidenceOf(entry) === 'exact');
    expect(exactNotes).not.toEqual([]);

    expect(ids(await seam.entries({ confidence: ['exact'], kind: ['change'], excludeStore: ['cart'] }))).toEqual(ids(exactNotes));
    expect(await seam.entries({ confidence: ['exact'], kind: ['created'] })).toEqual([]);
  });

  it('takes null or an empty list for an optional input as no filter', async () => {
    const all = await seam.entries();

    for (const omitted of [
      { store: null, cause: null, path: null, since: null, session: null, limit: null },
      { confidence: [], kind: [], excludeStore: [] },
      { confidence: null, kind: null, excludeStore: null },
    ]) {
      expect(ids(await seam.entries(omitted)), JSON.stringify(omitted)).toEqual(ids(all));
      // summarize_entries takes the same inputs but `limit`.
      const filters: Record<string, unknown> = { ...omitted };
      delete filters['limit'];
      expect(await seam.agent.call('summarize_entries', filters), JSON.stringify(filters)).toEqual(await seam.agent.call('summarize_entries'));
    }
    expect(await seam.agent.call('get_state', { store: 'cart', path: null, at: null, session: null })).toEqual(
      await seam.agent.call('get_state', { store: 'cart' }),
    );
  });

  it('refuses an input the tool does not take, such as a renamed one, rather than ignore it', async () => {
    expect(await seam.agent.callError('list_entries', { method: 'addItem' })).toContain('method');
    expect(await seam.agent.callError('find_first', { store: 'cart', path: 'customer', equals: null, flags: 'i' })).toContain('flags');
  });

  it('refuses an unknown level or kind', async () => {
    expect(await seam.agent.callError('list_entries', { confidence: ['sure'] })).toMatch(/confidence/);
    expect(await seam.agent.callError('list_entries', { kind: ['changes'] })).toMatch(/kind/);
  });

  it('reads a since of digits as an entry id, not a year', async () => {
    const all = await seam.entries();
    const since = all[1]!.id;

    expect(ids(await seam.entries({ since: String(since) }))).toEqual(ids(all.slice(2)));
  });

  it('gives the total that matched, all of them, next to a page of the newest or of those after since', async () => {
    const all = await seam.entries();
    const changes = all.filter((entry) => entry.kind === 'change');
    expect(changes.length).toBeGreaterThan(3);

    const newest = (await seam.agent.call('list_entries', { kind: ['change'], limit: 2 })) as Listed;
    expect(newest.total).toBe(changes.length);
    expect(ids(newest)).toEqual(ids(changes.slice(-2)));

    const afterFirst = (await seam.agent.call('list_entries', { kind: ['change'], since: changes[0]!.id, limit: 2 })) as Listed;
    expect(afterFirst.total).toBe(changes.length - 1);
    expect(ids(afterFirst)).toEqual(ids(changes.slice(1, 3)));
  });
});

describe('the cause filter', () => {
  const seam = useSeamThree('shop');

  it('matches a method by its bare or qualified name, and a causedBy label', async () => {
    const all = await seam.entries();
    const chainOf = (entry: Entry) => (entry['cause'] as { chain?: string } | undefined)?.chain;
    const addItem = all.filter((entry) => chainOf(entry) === 'cart.addItem');
    expect(addItem.length).toBeGreaterThan(0);

    expect(ids(await seam.entries({ cause: 'addItem' }))).toEqual(ids(addItem));
    expect(ids(await seam.entries({ cause: 'cart.addItem' }))).toEqual(ids(addItem));
    expect(ids(await seam.entries({ cause: 'note.addItem' }))).toEqual([]);
    expect(await seam.entries({ cause: 'pin shortcut' })).toMatchObject([{ kind: 'change', store: 'note#2' }]);
  });

  it('matches an NgRx event type in a chain, exactly', async () => {
    // A variant of the shop fixture where placing the order dispatched `[Order] placed`, whose reducer made the change.
    const shop = readFixture('shop');
    const entries = shop['entries'] as { kind: string; cause?: { confidence: string; calls?: { method?: string }[] } }[];
    const placed = entries.find((entry) => entry.kind === 'change' && entry.cause?.calls?.[0]?.method === 'place');
    if (!placed) throw new Error('The shop fixture no longer has a change made by cart.place');
    placed.cause!.calls!.push({ event: '[Order] placed' } as { method?: string });
    const { session } = (await seam.agent.call('import_session', {
      path: seam.file('event.whystate.json', JSON.stringify(shop)),
    })) as { session: string };

    const found = await seam.entries({ session, cause: '[Order] placed' });

    expect(found).toMatchObject([{ kind: 'change', cause: { chain: 'cart.place > [Order] placed' } }]);
    expect(await seam.entries({ session, cause: '[order] placed' })).toEqual([]);
    expect(await seam.entries({ session, cause: 'placed' })).toEqual([]);
  });
});

/**
 * The summary summarize_entries should give of `entries`, as list_entries
 * gave them, counted here: stores by most changes, then by name; chains by
 * count, then oldest first; counts of zero left out.
 */
function expectedSummary(entries: Entry[]) {
  const count = (counts: Record<string, number>, key: string) => ({ ...counts, [key]: (counts[key] ?? 0) + 1 });
  const changes = entries.filter((entry) => entry.kind === 'change');
  const stores: { name: string; changes: number; confidence: Record<string, number> }[] = [];
  const chains: { key: string; count: number; [field: string]: unknown }[] = [];
  let kinds: Record<string, number> = {};
  for (const entry of entries) kinds = count(kinds, entry.kind);
  let confidence: Record<string, number> = {};
  for (const change of changes) {
    const cause = change['cause'] as { confidence: string; chain?: string; chains?: string[] };
    confidence = count(confidence, cause.confidence);
    const name = change.store!.slice(0, change.store!.lastIndexOf('#'));
    let store = stores.find((item) => item.name === name);
    if (!store) stores.push((store = { name, changes: 0, confidence: {} }));
    store.changes += 1;
    store.confidence = count(store.confidence, cause.confidence);
    if (cause.confidence === 'unknown') continue;
    const key = JSON.stringify(cause);
    const chain = chains.find((item) => item.key === key);
    if (chain) chain.count += 1;
    else chains.push({ key, ...cause, count: 1 });
  }
  stores.sort((a, b) => b.changes - a.changes || (a.name < b.name ? -1 : 1));
  return {
    total: entries.length,
    first: entries.length === 0 ? null : { id: entries[0]!.id, time: entries[0]!.time },
    last: entries.length === 0 ? null : { id: entries.at(-1)!.id, time: entries.at(-1)!.time },
    kinds,
    confidence,
    stores,
    chains: chains
      .sort((a, b) => b.count - a.count)
      .slice(0, 20)
      .map(({ key: _key, ...chain }) => chain),
  };
}

describe('summarize_entries', () => {
  const seam = useSeamThree('shop');

  it('counts the whole log by kind, store, confidence and chain', async () => {
    const all = await seam.entries();
    const expected = expectedSummary(all);
    expect(expected.stores.map((store) => store.name)).toEqual(['cart', 'note']);
    expect(Object.keys(expected.confidence)).toHaveLength(4);
    expect(expected.chains.some((chain) => chain['confidence'] === 'ambiguous')).toBe(true);

    expect(await seam.agent.call('summarize_entries')).toEqual(expected);
    // eslint-disable-next-line no-restricted-syntax -- 0 is no entry id but the start of the log, the case under test.
    expect(await seam.agent.call('summarize_entries', { since: 0 })).toEqual(expected);
  });

  it('counts only the entries the filters keep', async () => {
    const all = await seam.entries();
    const since = all.find((entry) => entry.store?.startsWith('note#'))!.id;
    for (const filter of [
      { store: 'cart', since },
      { excludeStore: ['cart'] },
      { confidence: ['likely', 'ambiguous', 'unknown'] },
      { kind: ['created', 'destroyed'] },
      { cause: 'addItem' },
      { path: 'customer' },
    ]) {
      expect(await seam.agent.call('summarize_entries', filter), JSON.stringify(filter)).toEqual(expectedSummary(await seam.entries(filter)));
    }
  });

  it('gives no first or last entry when nothing matches', async () => {
    expect(await seam.agent.call('summarize_entries', { store: 'no such store' })).toEqual({
      total: 0,
      first: null,
      last: null,
      kinds: {},
      confidence: {},
      stores: [],
      chains: [],
    });
  });
});

describe('summarize_entries on a store named __proto__', () => {
  const seam = useSeamThree();

  it('counts it as any other store', async () => {
    const shop = JSON.stringify(readFixture('shop')).replaceAll(/"note(#\d+)?"/g, '"__proto__$1"');
    const { session } = (await seam.agent.call('import_session', { path: seam.file('proto.whystate.json', shop) })) as { session: string };
    const summary = (await seam.agent.call('summarize_entries', { session })) as ReturnType<typeof expectedSummary>;

    expect(summary).toEqual(expectedSummary(await seam.entries({ session })));
    expect(summary.stores.map((store) => store.name)).toEqual(['cart', '__proto__']);
    expect(summary.chains.map((chain) => chain['chain'])).toContain('__proto__.write');
  });
});

describe('since: 0', () => {
  const seam = useSeamThree('shop');

  it('starts list_entries, path_history and find_first at the start of the log', async () => {
    const all = await seam.entries();
    const first = all[0]!;
    expect(first.kind).toBe('created');

    expect(ids(await seam.entries({ since: 0 }))).toEqual(ids(all));
    // eslint-disable-next-line no-restricted-syntax -- 0 is no entry id but the start of the log, the case under test.
    const { items } = (await seam.agent.call('path_history', { store: 'cart', path: 'total', since: 0 })) as { items: unknown[] };
    expect(items[0]).toEqual(expect.objectContaining({ id: first.id, kind: 'created' }));
    // eslint-disable-next-line no-restricted-syntax -- 0 is no entry id but the start of the log, the case under test.
    expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', equals: 0, since: 0 })).toMatchObject({
      found: 'already true',
      id: first.id,
      from: 'created',
    });
  });
});
