import { TestBed } from '@angular/core/testing';
import { inject } from '@angular/core';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { connectAgent, startDaemon, type Agent, type Daemon } from './testing/harness';

const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ items: [] as { name: string; price: number }[], total: 0 }),
  withMethods((store) => ({
    addItem(name: string, price: number): void {
      patchState(store, (state) => ({ items: [...state.items, { name, price }], total: state.total + price }));
    },
    count(): number {
      return store.items().length;
    },
    clear(): void {
      patchState(store, { items: [], total: 0 });
    },
    // Calls through `this`, the store instance, so the nested call is a wrapped one.
    replaceAll(items: { name: string; price: number }[]): void {
      this.clear();
      for (const item of items) this.addItem(item.name, item.price);
    },
  })),
  withWhyState('cart'),
);

const OrderStore = signalStore(
  { providedIn: 'root' },
  withState({ status: 'open' as 'open' | 'placed' }),
  withMethods((store, cart = inject(CartStore)) => ({
    checkout(): void {
      patchState(store, { status: 'placed' });
      cart.clear();
    },
  })),
  withWhyState('order'),
);

// A mistake whystate warns about: methods defined after withWhyState() aren't wrapped.
const CounterStore = signalStore(
  { providedIn: 'root' },
  withState({ count: 0 }),
  withWhyState('counter'),
  withMethods((store) => ({
    increment(): void {
      patchState(store, (state) => ({ count: state.count + 1 }));
    },
  })),
);

describe('causes', () => {
  let daemon: Daemon;
  let agent: Agent;

  beforeEach(async () => {
    daemon = await startDaemon();
    agent = await connectAgent(daemon.port);
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: daemon.url })] });
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await agent?.close();
    await daemon?.stop();
  });

  it('attributes a change made inside a method to that method, with its arguments', async () => {
    TestBed.inject(CartStore).addItem('apple', 3);

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, store: 'cart#1', kind: 'created' },
      { id: 2, store: 'cart#1', kind: 'change', cause: { confidence: 'exact', chain: 'addItem' } },
    ]);
    expect(await agent.call('get_change', { id: 2 })).toMatchObject({
      cause: { confidence: 'exact', chain: 'addItem', calls: [{ store: 'cart#1', method: 'addItem', args: ['apple', 3] }] },
    });
  });

  it('records nested calls within a store as a chain', async () => {
    const cart = TestBed.inject(CartStore);
    cart.addItem('apple', 3);
    cart.replaceAll([{ name: 'pear', price: 4 }]);

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, cause: { confidence: 'exact', chain: 'addItem' } },
      { id: 3, cause: { confidence: 'exact', chain: 'replaceAll > clear' } },
      { id: 4, cause: { confidence: 'exact', chain: 'replaceAll > addItem' } },
    ]);
    expect(await agent.call('get_change', { id: 4 })).toMatchObject({
      cause: {
        calls: [
          { store: 'cart#1', method: 'replaceAll', args: [[{ name: 'pear', price: 4 }]] },
          { store: 'cart#1', method: 'addItem', args: ['pear', 4] },
        ],
      },
    });
  });

  it('records calls into another inspected store as one chain', async () => {
    TestBed.inject(CartStore).addItem('apple', 3);
    TestBed.inject(OrderStore).checkout();

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, store: 'cart#1', kind: 'created' },
      { id: 2, store: 'cart#1', cause: { chain: 'addItem' } },
      { id: 3, store: 'order#1', kind: 'created' },
      { id: 4, store: 'order#1', cause: { confidence: 'exact', chain: 'checkout' } },
      { id: 5, store: 'cart#1', cause: { confidence: 'exact', chain: 'checkout > clear' } },
    ]);
    expect(await agent.call('get_change', { id: 5 })).toMatchObject({
      cause: {
        calls: [
          { store: 'order#1', method: 'checkout', args: [] },
          { store: 'cart#1', method: 'clear', args: [] },
        ],
      },
    });
  });

  it('filters changes by a method anywhere in their chain', async () => {
    TestBed.inject(CartStore).addItem('apple', 3);
    TestBed.inject(OrderStore).checkout();

    await expect.poll(() => agent.call('list_changes', { method: 'checkout' })).toMatchObject([{ id: 4 }, { id: 5 }]);
    expect(await agent.call('list_changes', { method: 'clear' })).toMatchObject([{ id: 5 }]);
    expect(await agent.call('list_changes', { method: 'clear', store: 'order' })).toEqual([]);
  });

  it('marks a change made outside any wrapped method unknown, and warns once that methods may follow withWhyState()', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const counter = TestBed.inject(CounterStore);
    counter.increment();
    counter.increment();

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, store: 'counter#1', kind: 'created' },
      { id: 2, store: 'counter#1', cause: { confidence: 'unknown' } },
      { id: 3, store: 'counter#1', cause: { confidence: 'unknown' } },
    ]);
    expect(await agent.call('get_change', { id: 2 })).toMatchObject({ cause: { confidence: 'unknown' } });
    const uncaused = warn.mock.calls.filter(([message]) => String(message).includes('withWhyState()'));
    expect(uncaused).toEqual([[expect.stringContaining('counter#1 changed outside any of its methods')]]);
  });

  // withWhyState() replaces each earlier method with a wrapper of the same name
  // in NgRx's internal list of members, which the store instance is built from.
  // If NgRx changes how it builds the instance or replaces a member that reuses
  // a name, this fails.
  it('replaces each method with a wrapper under its own name, without NgRx warning about overridden members', async () => {
    const warn = vi.spyOn(console, 'warn');
    const cart = TestBed.inject(CartStore);
    cart.addItem('apple', 3);

    expect(cart.count()).toBe(1);
    await expect.poll(() => agent.call('get_change', { id: 2 })).toMatchObject({
      cause: { confidence: 'exact', calls: [{ store: 'cart#1', method: 'addItem' }] },
    });
    expect(warn.mock.calls.filter(([message]) => String(message).includes('cannot be overridden'))).toEqual([]);
  });
});
