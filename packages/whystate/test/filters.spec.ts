import { describe, expect, it } from 'vitest';
import { ids, readFixture, useSeamThree, type Entry } from './harness.ts';

/** A change's cause confidence, as list_changes gives it. */
const confidenceOf = (entry: Entry) => (entry['cause'] as { confidence: string } | undefined)?.confidence;

describe('list_changes filters', () => {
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

  it('refuses an empty list of levels or kinds, and an unknown one', async () => {
    expect(await seam.agent.callError('list_changes', { confidence: [] })).toMatch(/confidence/);
    expect(await seam.agent.callError('list_changes', { kind: ['changes'] })).toMatch(/kind/);
  });
});

/**
 * The summary summarize_changes should give of `entries`, as list_changes
 * gave them, counted here: stores by most changes, then by name; chains by
 * count, then oldest first; counts of zero left out.
 */
function expectedSummary(entries: Entry[]) {
  const count = (counts: Record<string, number>, key: string) => ({ ...counts, [key]: (counts[key] ?? 0) + 1 });
  const changes = entries.filter((entry) => entry.kind === 'change');
  const stores: { store: string; changes: number; confidence: Record<string, number> }[] = [];
  const chains: { key: string; count: number; [field: string]: unknown }[] = [];
  let kinds: Record<string, number> = {};
  for (const entry of entries) kinds = count(kinds, entry.kind);
  let confidence: Record<string, number> = {};
  for (const change of changes) {
    const cause = change['cause'] as { confidence: string; chain?: string; candidates?: string[] };
    confidence = count(confidence, cause.confidence);
    const name = change.store!.slice(0, change.store!.lastIndexOf('#'));
    let store = stores.find((item) => item.store === name);
    if (!store) stores.push((store = { store: name, changes: 0, confidence: {} }));
    store.changes += 1;
    store.confidence = count(store.confidence, cause.confidence);
    if (cause.confidence === 'unknown') continue;
    const key = JSON.stringify(cause);
    const chain = chains.find((item) => item.key === key);
    if (chain) chain.count += 1;
    else chains.push({ key, ...cause, count: 1 });
  }
  stores.sort((a, b) => b.changes - a.changes || (a.store < b.store ? -1 : 1));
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

describe('summarize_changes', () => {
  const seam = useSeamThree('shop');

  it('counts the whole log by kind, store, confidence and chain', async () => {
    const all = await seam.entries();
    const expected = expectedSummary(all);
    expect(expected.stores.map((store) => store.store)).toEqual(['cart', 'note']);
    expect(Object.keys(expected.confidence)).toHaveLength(4);
    expect(expected.chains.some((chain) => chain['confidence'] === 'ambiguous')).toBe(true);

    expect(await seam.agent.call('summarize_changes')).toEqual(expected);
    // eslint-disable-next-line no-restricted-syntax -- 0 is no entry id but the start of the log, the case under test.
    expect(await seam.agent.call('summarize_changes', { since: 0 })).toEqual(expected);
  });

  it('counts only the entries the filters keep', async () => {
    const all = await seam.entries();
    const since = all.find((entry) => entry.store?.startsWith('note#'))!.id;
    for (const filter of [
      { store: 'cart', since },
      { excludeStore: ['cart'] },
      { confidence: ['likely', 'ambiguous', 'unknown'] },
      { kind: ['created', 'destroyed'] },
      { method: 'addItem' },
      { path: 'customer' },
    ]) {
      expect(await seam.agent.call('summarize_changes', filter), JSON.stringify(filter)).toEqual(expectedSummary(await seam.entries(filter)));
    }
  });

  it('gives no first or last entry when nothing matches', async () => {
    expect(await seam.agent.call('summarize_changes', { store: 'no such store' })).toEqual({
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

describe('summarize_changes on a store named __proto__', () => {
  const seam = useSeamThree();

  it('counts it as any other store', async () => {
    const shop = JSON.stringify(readFixture('shop')).replaceAll(/"note(#\d+)?"/g, '"__proto__$1"');
    const { session } = (await seam.agent.call('import_session', { path: seam.file('proto.whystate.json', shop) })) as { session: string };
    const summary = (await seam.agent.call('summarize_changes', { session })) as ReturnType<typeof expectedSummary>;

    expect(summary).toEqual(expectedSummary(await seam.entries({ session })));
    expect(summary.stores.map((store) => store.store)).toEqual(['cart', '__proto__']);
    expect(summary.chains.map((chain) => chain['chain'])).toContain('__proto__.write');
  });
});

describe('since: 0', () => {
  const seam = useSeamThree('shop');

  it('starts list_changes, path_history and find_first at the start of the log', async () => {
    const all = await seam.entries();
    const first = all[0]!;
    expect(first.kind).toBe('created');

    expect(ids(await seam.entries({ since: 0 }))).toEqual(ids(all));
    // eslint-disable-next-line no-restricted-syntax -- 0 is no entry id but the start of the log, the case under test.
    const [start] = (await seam.agent.call('path_history', { store: 'cart', path: 'total', since: 0 })) as unknown[];
    expect(start).toMatchObject({ id: first.id, kind: 'start', from: 'created' });
    // eslint-disable-next-line no-restricted-syntax -- 0 is no entry id but the start of the log, the case under test.
    expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', condition: { type: 'equals', value: 0 }, since: 0 })).toMatchObject({
      found: 'already true',
      id: first.id,
      from: 'created',
    });
  });
});
