import { TestBed } from '@angular/core/testing';
import { inject } from '@angular/core';
import { patchState, signalStore, type, withMethods, withState } from '@ngrx/signals';
import { Dispatcher, event, eventGroup, injectDispatch, on, withReducer } from '@ngrx/signals/events';
import { withWhyState } from './public-api';
import { ids, useSeamOne } from './testing/harness';

const cartEvents = eventGroup({
  source: 'Cart',
  events: {
    itemAdded: type<{ name: string; price: number }>(),
    cleared: type<void>(),
  },
});

/** A store driven only by events: its state changes in `withReducer` handlers. */
const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ items: [] as { name: string; price: number }[], total: 0 }),
  withReducer(
    on(cartEvents.itemAdded, ({ payload }, state) => ({
      items: [...state.items, payload],
      total: state.total + payload.price,
    })),
    on(cartEvents.cleared, () => ({ items: [], total: 0 })),
  ),
  withWhyState('cart'),
);

const orderPlaced = event('[Order] placed', type<{ orderId: string; placedAt: Date }>());

/** A store with both methods and events: `checkout` changes its own state, then dispatches an event other stores reduce. */
const OrderStore = signalStore(
  { providedIn: 'root' },
  withState({ status: 'open' as 'open' | 'placed' }),
  withMethods((store, dispatcher = inject(Dispatcher)) => ({
    checkout(orderId: string, placedAt: Date): void {
      patchState(store, { status: 'placed' });
      dispatcher.dispatch(orderPlaced({ orderId, placedAt }));
    },
  })),
  withReducer(on(orderPlaced, () => ({ status: 'placed' as const }))),
  withWhyState('order'),
);

const ReceiptStore = signalStore(
  { providedIn: 'root' },
  withState({ lastOrder: null as string | null }),
  withReducer(on(orderPlaced, ({ payload }) => ({ lastOrder: payload.orderId }))),
  withWhyState('receipt'),
);

describe('events', () => {
  const seam = useSeamOne();

  it('records each dispatched event as an entry, followed by the changes its reducers made, with the event as their exact cause', async () => {
    TestBed.inject(CartStore);
    const dispatch = TestBed.runInInjectionContext(() => injectDispatch(cartEvents));
    dispatch.itemAdded({ name: 'apple', price: 3 });
    dispatch.cleared();

    const [, addedEvent, added, clearedEvent, cleared] = await seam.agent.entries([
      { kind: 'created', store: 'cart#1' },
      { kind: 'event', event: '[Cart] itemAdded' },
      { kind: 'change', store: 'cart#1', cause: { confidence: 'exact', chain: '[Cart] itemAdded' } },
      { kind: 'event', event: '[Cart] cleared' },
      { kind: 'change', store: 'cart#1', cause: { confidence: 'exact', chain: '[Cart] cleared' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: addedEvent!.id })).toEqual({
      id: addedEvent!.id,
      kind: 'event',
      time: expect.any(String),
      event: '[Cart] itemAdded',
      payload: { name: 'apple', price: 3 },
    });
    expect(await seam.agent.call('get_entry', { id: added!.id })).toMatchObject({
      cause: {
        confidence: 'exact',
        chain: '[Cart] itemAdded',
        calls: [{ event: '[Cart] itemAdded', payload: { name: 'apple', price: 3 } }],
      },
    });
    // An event without a payload has none to show.
    expect(await seam.agent.call('get_entry', { id: clearedEvent!.id })).not.toHaveProperty('payload');
    expect(await seam.agent.call('get_entry', { id: cleared!.id })).toMatchObject({
      cause: { confidence: 'exact', chain: '[Cart] cleared', calls: [{ event: '[Cart] cleared' }] },
    });
  });

  it('records a method that dispatches an event, and the changes the event makes in other stores, as one chain', async () => {
    TestBed.inject(ReceiptStore);
    TestBed.inject(OrderStore).checkout('A-1', new Date('2026-12-12T10:00:00.000Z'));

    const [, , checkedOut, placed, receipt] = await seam.agent.entries([
      { kind: 'created', store: 'receipt#1' },
      { kind: 'created', store: 'order#1' },
      { kind: 'change', store: 'order#1', cause: { confidence: 'exact', chain: 'order.checkout' } },
      { kind: 'event', event: '[Order] placed' },
      // The order store's own reducer finds its state already placed, so it changes nothing.
      { kind: 'change', store: 'receipt#1', cause: { confidence: 'exact', chain: 'order.checkout > [Order] placed' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: placed!.id })).toMatchObject({
      payload: { orderId: 'A-1', placedAt: { $type: 'Date', value: '2026-12-12T10:00:00.000Z' } },
    });
    expect(await seam.agent.call('get_entry', { id: receipt!.id })).toMatchObject({
      cause: {
        calls: [
          { store: 'order#1', method: 'checkout', args: ['A-1', { $type: 'Date', value: '2026-12-12T10:00:00.000Z' }] },
          { event: '[Order] placed', payload: { orderId: 'A-1', placedAt: { $type: 'Date', value: '2026-12-12T10:00:00.000Z' } } },
        ],
      },
    });
    // The cause filter matches the method anywhere in the chain; an event entry is not a change.
    expect(ids(await seam.agent.call('list_entries', { cause: 'checkout' }))).toEqual(ids([checkedOut, receipt]));
    // An event belongs to no store, so a store filter leaves it out.
    expect(await seam.agent.call('list_entries', { store: 'receipt' })).toMatchObject({
      total: 2,
      entries: [
        { kind: 'created', store: 'receipt#1' },
        { kind: 'change', id: receipt!.id },
      ],
    });
  });
});
