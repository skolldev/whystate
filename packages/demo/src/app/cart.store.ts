import { inject } from '@angular/core';
import { patchState, signalStore, type, withMethods, withState } from '@ngrx/signals';
import { Dispatcher, eventGroup, on, withReducer } from '@ngrx/signals/events';
import { withWhyState } from 'ngx-whystate';
import { CatalogStore } from './catalog.store';
import type { Product } from './product-api';

export const cartEvents = eventGroup({
  source: 'Cart',
  events: {
    itemAdded: type<Product>(),
    cleared: type<void>(),
  },
});

/**
 * The store using the events plugin: its items change only in `withReducer`
 * handlers, so each of those changes has its event as its `exact` cause.
 * `checkout` is a method that calls into the catalog and dispatches an event,
 * so its changes show nested chains.
 */
export const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ items: [] as Product[], total: 0, orders: 0 }),
  withReducer(
    on(cartEvents.itemAdded, ({ payload }, state) => ({
      items: [...state.items, payload],
      total: state.total + payload.price,
    })),
    on(cartEvents.cleared, () => ({ items: [], total: 0 })),
  ),
  withMethods((store, catalog = inject(CatalogStore), dispatcher = inject(Dispatcher)) => ({
    checkout(): void {
      catalog.recordSale(store.items().map((item) => item.name));
      patchState(store, ({ orders }) => ({ orders: orders + 1 }));
      dispatcher.dispatch(cartEvents.cleared());
    },
  })),
  withWhyState('cart'),
);
