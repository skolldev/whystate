import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { ids, useSeamOne } from './testing/harness';

const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ items: [] as { name: string; price: number }[], total: 0, coupon: null as string | null }),
  withMethods((store) => ({
    addItem(name: string, price: number): void {
      patchState(store, (state) => ({ items: [...state.items, { name, price }] }));
      patchState(store, (state) => ({ total: state.total + price }));
    },
    applyCoupon(coupon: string): void {
      patchState(store, { coupon });
    },
  })),
  withWhyState('cart'),
);

describe('change history', () => {
  const seam = useSeamOne({ provide: false });

  function setUp(options: { snapshotEvery?: number } = {}) {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: seam.daemon.url, ...options })] });
    return TestBed.inject(CartStore);
  }

  it('records each patchState as its own change, even several in one tick', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');

    await seam.agent.entries([
      { store: 'cart#1', kind: 'created' },
      { store: 'cart#1', kind: 'change', paths: ['items'], cause: { confidence: 'exact', chain: 'cart.addItem' } },
      { store: 'cart#1', kind: 'change', paths: ['total'], cause: { confidence: 'exact', chain: 'cart.addItem' } },
      { store: 'cart#1', kind: 'change', paths: ['coupon'], cause: { confidence: 'exact', chain: 'cart.applyCoupon' } },
    ]);
  });

  it('filters changes by path, including changes to a parent or a child of it', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    const [, apple, appleTotal, coupon, pear, pearTotal] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['items'] },
      { kind: 'change', paths: ['total'] },
      { kind: 'change', paths: ['coupon'] },
      { kind: 'change', paths: ['items[1]'] },
      { kind: 'change', paths: ['total'] },
    ]);

    expect(ids(await seam.agent.call('list_entries', { path: 'total' }))).toEqual(ids([appleTotal, pearTotal]));
    // Adding the first item replaced the empty array; appending the pear left items[0] as it was.
    expect(ids(await seam.agent.call('list_entries', { path: 'items[0].price' }))).toEqual(ids([apple]));
    expect(ids(await seam.agent.call('list_entries', { path: 'items' }))).toEqual(ids([apple, pear]));
    expect(ids(await seam.agent.call('list_entries', { path: 'coupon', store: 'cart' }))).toEqual(ids([coupon]));
    expect(await seam.agent.call('list_entries', { store: 'basket' })).toEqual({ total: 0, entries: [] });
  });

  it('pages through changes with since and limit', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.addItem('pear', 4);

    const all = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['items'] },
      { kind: 'change', paths: ['total'] },
      { kind: 'change', paths: ['items[1]'] },
      { kind: 'change', paths: ['total'] },
    ]);

    expect(ids(await seam.agent.call('list_entries', { limit: 2 }))).toEqual(ids(all.slice(3)));
    expect(ids(await seam.agent.call('list_entries', { since: all[0]!.id, limit: 2 }))).toEqual(ids(all.slice(1, 3)));
  });

  it('gives the value at a path after each change that touched it, from its value at creation', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    const [created, apple, , , pear] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['items'] },
      { kind: 'change', paths: ['total'] },
      { kind: 'change', paths: ['coupon'] },
      { kind: 'change', paths: ['items[1]'] },
      { kind: 'change', paths: ['total'] },
    ]);

    expect(await seam.agent.call('path_history', { store: 'cart', path: 'items[1].name' })).toEqual({
      total: 3,
      items: [
        { id: created!.id, kind: 'created', time: created!.time, absent: true },
        // Adding the first item replaced the whole array, a parent of the path.
        { id: apple!.id, kind: 'change', time: apple!.time, absent: true, cause: { confidence: 'exact', chain: 'cart.addItem' } },
        { id: pear!.id, kind: 'change', time: pear!.time, value: 'pear', cause: { confidence: 'exact', chain: 'cart.addItem' } },
      ],
    });
  });

  it('finds the first change after which the value at a path meets a condition', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    const [, , , , , seven] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['items'] },
      { kind: 'change', paths: ['total'] },
      { kind: 'change', paths: ['coupon'] },
      { kind: 'change', paths: ['items[1]'] },
      { kind: 'change', paths: ['total'] },
    ]);

    expect(await seam.agent.call('find_first', { store: 'cart', path: 'total', equals: 7 })).toEqual({
      found: 'change',
      equals: 7,
      id: seven!.id,
      time: seven!.time,
      value: 7,
      cause: { confidence: 'exact', chain: 'cart.addItem' },
    });
  });

  it('diffs a store instance between an entry and the current state', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    const [, , appleTotal] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['items'] },
      { kind: 'change', paths: ['total'] },
      { kind: 'change', paths: ['coupon'] },
      { kind: 'change', paths: ['items[1]'] },
      { kind: 'change', paths: ['total'] },
    ]);

    expect(await seam.agent.call('diff', { store: 'cart', from: appleTotal!.id })).toEqual({
      store: 'cart#1',
      diff: [
        { op: 'add', path: 'items[1]', after: { name: 'pear', price: 4 } },
        { op: 'replace', path: 'total', before: 3, after: 7 },
        { op: 'replace', path: 'coupon', before: null, after: 'SAVE10' },
      ],
    });
  });

  it('returns one change with its diff, its stack trace and its cause', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.addItem('pear', 4);

    const [, , , , pearTotal] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['items'] },
      { kind: 'change', paths: ['total'] },
      { kind: 'change', paths: ['items[1]'] },
      { kind: 'change', paths: ['total'] },
    ]);

    expect(await seam.agent.call('get_entry', { id: pearTotal!.id })).toMatchObject({
      id: pearTotal!.id,
      kind: 'change',
      store: 'cart#1',
      cause: { confidence: 'exact', calls: [{ method: 'addItem', args: ['pear', 4] }] },
      diff: [{ op: 'replace', path: 'total', before: 3, after: 7 }],
      stack: expect.stringContaining('changes.spec.ts'),
    });
    // The newest entry is the pear's total, so the id after it isn't in the log yet.
    const unknown = pearTotal!.id + 1;
    expect(await seam.agent.callError('get_entry', { id: unknown })).toContain(`No entry #${unknown}`);
  });

  it('returns the state as of an older change', async () => {
    // Snapshots every 2 changes, so rebuilding goes through both snapshots and patches.
    const cart = setUp({ snapshotEvery: 2 });
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    const [created, apple, , coupon, pear] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['items'] },
      { kind: 'change', paths: ['total'] },
      { kind: 'change', paths: ['coupon'] },
      { kind: 'change', paths: ['items[1]'] },
      { kind: 'change', paths: ['total'] },
    ]);

    expect(await seam.agent.call('get_state', { store: 'cart', at: created!.id })).toEqual({ items: [], total: 0, coupon: null });
    expect(await seam.agent.call('get_state', { store: 'cart', at: apple!.id })).toEqual({
      items: [{ name: 'apple', price: 3 }],
      total: 0,
      coupon: null,
    });
    expect(await seam.agent.call('get_state', { store: 'cart#1', at: coupon!.id, path: 'coupon' })).toBe('SAVE10');
    expect(await seam.agent.call('get_state', { store: 'cart', at: pear!.id })).toEqual({
      items: [
        { name: 'apple', price: 3 },
        { name: 'pear', price: 4 },
      ],
      total: 3,
      coupon: 'SAVE10',
    });
  });

  it('keeps only the newest changes, and still rebuilds the state as of the oldest kept', async () => {
    await seam.restart({ maxEntries: 3 });
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    // The store's creation is dropped too.
    const [oldestKept] = await seam.agent.entries([
      { kind: 'change', paths: ['coupon'] },
      { kind: 'change', paths: ['items[1]'] },
      { kind: 'change', paths: ['total'] },
    ]);
    expect(await seam.agent.call('get_state', { store: 'cart', at: oldestKept!.id })).toEqual({
      items: [{ name: 'apple', price: 3 }],
      total: 3,
      coupon: 'SAVE10',
    });
    expect(await seam.agent.callError('get_state', { store: 'cart', at: oldestKept!.id - 1 })).toContain(
      'has been dropped from the log',
    );
  });

  it("tells an agent what get_state's `at` may point to", async () => {
    const description = await seam.agent.describe('get_state', 'at');

    expect(description).toContain('any entry in the session');
    expect(description).toContain('did not exist yet');
    expect(description).toContain('dropped from the log');
  });
});
