import { TestBed } from '@angular/core/testing';
import { inject } from '@angular/core';
import {
  patchState,
  signalStore,
  withMethods,
  withState,
  type EmptyFeatureResult,
  type SignalStoreFeature,
  type SignalStoreFeatureResult,
} from '@ngrx/signals';
import { withWhyState } from './public-api';
import { ids, useSeamOne } from './testing/harness';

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

// What a release of @ngrx/signals that builds the store differently could do:
// the store instance ends up with the methods it had before withWhyState().
function dropWrappers<Input extends SignalStoreFeatureResult>(
  feature: SignalStoreFeature<Input, EmptyFeatureResult>,
): SignalStoreFeature<Input, EmptyFeatureResult> {
  return (store) => ({ ...feature(store), methods: store.methods });
}

const LegacyStore = signalStore(
  { providedIn: 'root' },
  withState({ count: 0 }),
  withMethods((store) => ({
    increment(): void {
      patchState(store, (state) => ({ count: state.count + 1 }));
    },
  })),
  dropWrappers(withWhyState('legacy')),
);

// What a release of @ngrx/signals that puts members on the store instance
// without assigning them (Object.defineProperty, a spread) would do: the
// wrappers reach the instance, but withWhyState()'s probe never sees it.
function hideFromProbe<Input extends SignalStoreFeatureResult>(
  feature: SignalStoreFeature<Input, EmptyFeatureResult>,
): SignalStoreFeature<Input, EmptyFeatureResult> {
  return (store) => {
    const result = feature(store);
    // Drops the symbol-keyed props, here only withWhyState()'s probe: to the probe, the same as never being assigned to the instance.
    const props = Object.fromEntries(Object.entries(result.props)) as typeof result.props;
    return { ...result, props };
  };
}

const UnprobedStore = signalStore(
  { providedIn: 'root' },
  withState({ count: 0 }),
  withMethods((store) => ({
    increment(): void {
      patchState(store, (state) => ({ count: state.count + 1 }));
    },
  })),
  hideFromProbe(withWhyState('unprobed')),
);

// Two withWhyState() features on one store: the second wraps the first's wrappers.
const TwiceRecordedStore = signalStore(
  { providedIn: 'root' },
  withState({ count: 0 }),
  withMethods((store) => ({
    increment(): void {
      patchState(store, (state) => ({ count: state.count + 1 }));
    },
  })),
  withWhyState('inner'),
  withWhyState('outer'),
);

describe('causes', () => {
  const seam = useSeamOne();

  it('attributes a change made inside a method to that method, with its arguments', async () => {
    TestBed.inject(CartStore).addItem('apple', 3);

    const [, added] = await seam.agent.entries([
      { store: 'cart#1', kind: 'created' },
      { store: 'cart#1', kind: 'change', cause: { confidence: 'exact', chain: 'cart.addItem' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: added!.id })).toMatchObject({
      cause: { confidence: 'exact', chain: 'cart.addItem', calls: [{ store: 'cart#1', method: 'addItem', args: ['apple', 3] }] },
    });
  });

  it('records nested calls within a store as a chain', async () => {
    const cart = TestBed.inject(CartStore);
    cart.addItem('apple', 3);
    cart.replaceAll([{ name: 'pear', price: 4 }]);

    const [, , , nested] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', cause: { confidence: 'exact', chain: 'cart.addItem' } },
      { kind: 'change', cause: { confidence: 'exact', chain: 'cart.replaceAll > cart.clear' } },
      { kind: 'change', cause: { confidence: 'exact', chain: 'cart.replaceAll > cart.addItem' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: nested!.id })).toMatchObject({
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

    const [, , , , cleared] = await seam.agent.entries([
      { store: 'cart#1', kind: 'created' },
      { store: 'cart#1', kind: 'change', cause: { chain: 'cart.addItem' } },
      { store: 'order#1', kind: 'created' },
      { store: 'order#1', kind: 'change', cause: { confidence: 'exact', chain: 'order.checkout' } },
      { store: 'cart#1', kind: 'change', cause: { confidence: 'exact', chain: 'order.checkout > cart.clear' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: cleared!.id })).toMatchObject({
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

    const [, , , checkedOut, cleared] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', cause: { chain: 'cart.addItem' } },
      { kind: 'created' },
      { kind: 'change', cause: { chain: 'order.checkout' } },
      { kind: 'change', cause: { chain: 'order.checkout > cart.clear' } },
    ]);

    expect(ids(await seam.agent.call('list_entries', { cause: 'checkout' }))).toEqual(ids([checkedOut, cleared]));
    expect(ids(await seam.agent.call('list_entries', { cause: 'clear' }))).toEqual(ids([cleared]));
    expect(await seam.agent.call('list_entries', { cause: 'clear', store: 'order' })).toEqual({ total: 0, entries: [] });
  });

  it('marks a change made outside any wrapped method unknown, and warns once with the usual reasons', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const counter = TestBed.inject(CounterStore);
    counter.increment();
    counter.increment();

    const [, first] = await seam.agent.entries([
      { store: 'counter#1', kind: 'created' },
      { store: 'counter#1', kind: 'change', cause: { confidence: 'unknown' } },
      { store: 'counter#1', kind: 'change', cause: { confidence: 'unknown' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: first!.id })).toMatchObject({ cause: { confidence: 'unknown' } });
    const uncaused = warn.mock.calls.filter(([message]) => String(message).includes('withWhyState()'));
    expect(uncaused).toEqual([
      [
        expect.stringMatching(
          /counter#1 changed outside any of its methods.*methods after withWhyState\(\).*hook.*signalMethod.*When the cause is unknown/s,
        ),
      ],
    ]);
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
    const [, added] = await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }]);
    expect(await seam.agent.call('get_entry', { id: added!.id })).toMatchObject({
      cause: { confidence: 'exact', calls: [{ store: 'cart#1', method: 'addItem' }] },
    });
    expect(warn.mock.calls.filter(([message]) => String(message).includes('cannot be overridden'))).toEqual([]);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('@ngrx/signals'))).toEqual([]);
  });

  it('warns once that it cannot wrap methods on this NgRx version when the store drops the wrappers, instead of blaming placement', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const legacy = TestBed.inject(LegacyStore);
    legacy.increment();
    legacy.increment();

    const [, first] = await seam.agent.entries([
      { store: 'legacy#1', kind: 'created' },
      { store: 'legacy#1', kind: 'change', cause: { confidence: 'unknown' } },
      { store: 'legacy#1', kind: 'change', cause: { confidence: 'unknown' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: first!.id })).toMatchObject({ cause: { confidence: 'unknown' } });
    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages.filter((message) => message.includes('@ngrx/signals'))).toEqual([
      expect.stringMatching(/can't wrap the methods of legacy stores on this version of @ngrx\/signals.*unknown.*\^22\.0\.0/),
    ]);
    expect(messages.filter((message) => message.includes('changed outside any of its methods'))).toEqual([]);
  });

  it('gives no warning about wrapping methods when it cannot find the store instance to check, and still records the causes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unprobed = TestBed.inject(UnprobedStore);
    unprobed.increment();

    const [, incremented] = await seam.agent.entries([
      { store: 'unprobed#1', kind: 'created' },
      { store: 'unprobed#1', kind: 'change', cause: { chain: 'unprobed.increment' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: incremented!.id })).toMatchObject({
      cause: { confidence: 'exact', calls: [{ store: 'unprobed#1', method: 'increment' }] },
    });
    expect(warn.mock.calls.filter(([message]) => String(message).includes('@ngrx/signals'))).toEqual([]);
  });

  it("gives no warning about wrapping methods when a second withWhyState() wraps the first's wrappers", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    TestBed.inject(TwiceRecordedStore).increment();

    await seam.agent.entries([
      { store: 'inner#1', kind: 'created' },
      { store: 'outer#1', kind: 'created' },
      { store: 'inner#1', kind: 'change', cause: { confidence: 'exact' } },
      { store: 'outer#1', kind: 'change', cause: { confidence: 'exact' } },
    ]);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('@ngrx/signals'))).toEqual([]);
  });
});
