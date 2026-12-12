import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { connectAgent, startDaemon, type Agent, type Daemon } from './testing/harness';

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
  let daemon: Daemon;
  let agent: Agent;

  beforeEach(async () => {
    daemon = await startDaemon();
    agent = await connectAgent(daemon.port);
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await agent?.close();
    await daemon?.stop();
  });

  function setUp(options: { snapshotEvery?: number } = {}) {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: daemon.url, ...options })] });
    return TestBed.inject(CartStore);
  }

  it('records each patchState as its own change, even several in one tick', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, store: 'cart#1', kind: 'created' },
      { id: 2, store: 'cart#1', kind: 'change', paths: ['items'], cause: { confidence: 'exact', chain: 'addItem' } },
      { id: 3, store: 'cart#1', kind: 'change', paths: ['total'], cause: { confidence: 'exact', chain: 'addItem' } },
      { id: 4, store: 'cart#1', kind: 'change', paths: ['coupon'], cause: { confidence: 'exact', chain: 'applyCoupon' } },
    ]);
  });

  it('filters changes by path, including changes to a parent or a child of it', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    await expect.poll(() => agent.call('list_changes', { path: 'total' })).toMatchObject([{ id: 3 }, { id: 6 }]);
    expect(await agent.call('list_changes', { path: 'items[0].price' })).toMatchObject([{ id: 2 }, { id: 5 }]);
    expect(await agent.call('list_changes', { path: 'coupon', store: 'cart' })).toMatchObject([{ id: 4 }]);
    expect(await agent.call('list_changes', { store: 'basket' })).toEqual([]);
  });

  it('pages through changes with since and limit', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.addItem('pear', 4);

    await expect.poll(() => agent.call('list_changes', { limit: 2 })).toMatchObject([{ id: 4 }, { id: 5 }]);
    expect(await agent.call('list_changes', { since: 1, limit: 2 })).toMatchObject([{ id: 2 }, { id: 3 }]);
  });

  it('returns one change with its diff, its stack trace and its cause', async () => {
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.addItem('pear', 4);

    await expect.poll(() => agent.call('get_change', { id: 5 })).toMatchObject({
      id: 5,
      store: 'cart#1',
      cause: { confidence: 'exact', calls: [{ method: 'addItem', args: ['pear', 4] }] },
      diff: [{ op: 'replace', path: 'total', before: 3, after: 7 }],
      stack: expect.stringContaining('changes.spec.ts'),
    });
    expect(await agent.callError('get_change', { id: 99 })).toContain('No entry #99');
  });

  it('returns the state as of an older change', async () => {
    // Snapshots every 2 changes, so rebuilding goes through both snapshots and patches.
    const cart = setUp({ snapshotEvery: 2 });
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    await expect.poll(() => agent.call('get_state', { store: 'cart', path: 'total' })).toBe(7);
    // #1 is the store's creation.
    expect(await agent.call('get_state', { store: 'cart', at: 1 })).toEqual({ items: [], total: 0, coupon: null });
    expect(await agent.call('get_state', { store: 'cart', at: 2 })).toEqual({
      items: [{ name: 'apple', price: 3 }],
      total: 0,
      coupon: null,
    });
    expect(await agent.call('get_state', { store: 'cart#1', at: 4, path: 'coupon' })).toBe('SAVE10');
    expect(await agent.call('get_state', { store: 'cart', at: 5 })).toEqual({
      items: [
        { name: 'apple', price: 3 },
        { name: 'pear', price: 4 },
      ],
      total: 3,
      coupon: 'SAVE10',
    });
  });

  it('keeps only the newest changes, and still rebuilds the state as of the oldest kept', async () => {
    await agent.close();
    await daemon.stop();
    daemon = await startDaemon({ maxChanges: 3 });
    agent = await connectAgent(daemon.port);
    const cart = setUp();
    cart.addItem('apple', 3);
    cart.applyCoupon('SAVE10');
    cart.addItem('pear', 4);

    // #1 is the store's creation, which the cap drops too.
    await expect.poll(() => agent.call('list_changes')).toMatchObject([{ id: 4 }, { id: 5 }, { id: 6 }]);
    expect(await agent.call('get_state', { store: 'cart', at: 4 })).toEqual({
      items: [{ name: 'apple', price: 3 }],
      total: 3,
      coupon: 'SAVE10',
    });
    expect(await agent.callError('get_state', { store: 'cart', at: 3 })).toContain('no longer in the log');
  });
});
