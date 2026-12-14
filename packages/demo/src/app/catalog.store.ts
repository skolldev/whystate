import { inject } from '@angular/core';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { rxMethod } from '@ngrx/signals/rxjs-interop';
import { pipe, switchMap, tap } from 'rxjs';
import { withWhyState } from 'ngx-whystate';
import { ProductApi, type Product } from './product-api';

/**
 * The store with async work: an `rxMethod` search and an async method. Their
 * changes after the backend answers have no synchronous cause, so whystate puts
 * them down to the calls still in flight: `likely` with one, `ambiguous` with
 * both.
 */
export const CatalogStore = signalStore(
  { providedIn: 'root' },
  withState({
    query: '',
    searching: false,
    results: [] as Product[],
    featured: [] as Product[],
    sold: {} as Record<string, number>,
  }),
  withMethods((store, api = inject(ProductApi)) => ({
    // A new search cancels the one before it.
    search: rxMethod<string>(
      pipe(
        tap((query) => patchState(store, { query, searching: true })),
        switchMap((query) => api.search(query).pipe(tap((results) => patchState(store, { results, searching: false })))),
      ),
    ),
    async loadFeatured(): Promise<void> {
      const featured = await api.featured();
      patchState(store, { featured });
    },
    /** Called by the cart's `checkout`, so its change has the chain `cart.checkout > catalog.recordSale`. */
    recordSale(names: string[]): void {
      patchState(store, ({ sold }) => {
        const next = { ...sold };
        for (const name of names) next[name] = (next[name] ?? 0) + 1;
        return { sold: next };
      });
    },
  })),
  withWhyState('catalog'),
);
