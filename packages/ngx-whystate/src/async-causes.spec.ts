import { TestBed } from '@angular/core/testing';
import { Injectable, Injector, inject } from '@angular/core';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { rxMethod } from '@ngrx/signals/rxjs-interop';
import { Subject, config, from, mergeMap, pipe, switchMap, tap } from 'rxjs';
import { withWhyState } from './public-api';
import { useSeamOne } from './testing/harness';

/** A fake backend whose replies the test sends, so it decides when async work finishes. */
@Injectable({ providedIn: 'root' })
class Api {
  readonly #pending = new Map<string, { resolve: (items: string[]) => void; reject: (error: Error) => void }>();

  get(query: string): Promise<string[]> {
    return new Promise((resolve, reject) => this.#pending.set(query, { resolve, reject }));
  }

  reply(query: string, items: string[]): void {
    this.#take(query).resolve(items);
  }

  fail(query: string): void {
    this.#take(query).reject(new Error(`${query} failed`));
  }

  #take(query: string) {
    const pending = this.#pending.get(query);
    if (!pending) throw new Error(`No request for ${query}`);
    this.#pending.delete(query);
    return pending;
  }
}

const CatalogStore = signalStore(
  { providedIn: 'root', protectedState: false },
  withState({ query: '', items: [] as string[], featured: [] as string[] }),
  withMethods((store, api = inject(Api)) => ({
    async load(query: string): Promise<number> {
      const items = await api.get(query);
      patchState(store, { items });
      return items.length;
    },
    async loadFeatured(query: string): Promise<void> {
      patchState(store, { featured: await api.get(query) });
    },
    async find(query: string): Promise<void> {
      patchState(store, { query });
      patchState(store, { items: await api.get(query) });
    },
    // A new search cancels the one before it.
    search: rxMethod<string>(
      pipe(switchMap((query) => from(api.get(query)).pipe(tap((items) => patchState(store, { items }))))),
    ),
    // Notes the query synchronously, then searches.
    searchNow: rxMethod<string>(
      pipe(
        tap((query) => patchState(store, { query })),
        switchMap((query) => from(api.get(query)).pipe(tap((items) => patchState(store, { items })))),
      ),
    ),
    // Searches run side by side.
    searchAll: rxMethod<string>(
      pipe(mergeMap((query) => from(api.get(query)).pipe(tap((items) => patchState(store, { items }))))),
    ),
  })),
  withWhyState('catalog'),
);

const ShelfStore = signalStore(
  { providedIn: 'root' },
  withState({ shelf: '' }),
  withMethods((store, catalog = inject(CatalogStore)) => ({
    restock(shelf: string): Promise<number> {
      patchState(store, { shelf });
      return catalog.load(shelf);
    },
  })),
  withWhyState('shelf'),
);

/** Lets pending promise callbacks and the app's messages run. */
const settle = () => new Promise((resolve) => setTimeout(resolve));

describe('async causes', () => {
  const seam = useSeamOne();

  describe('with promises', () => {
    it('attributes a change before the first await to the method, as exact', async () => {
      const found = TestBed.inject(CatalogStore).find('apples');
      TestBed.inject(Api).reply('apples', ['granny smith']);
      await found;

      await seam.agent.entries([
        { kind: 'created' },
        { kind: 'change', paths: ['query'], cause: { confidence: 'exact', chain: 'catalog.find' } },
        { kind: 'change', paths: ['items'], cause: { confidence: 'likely', chain: 'catalog.find' } },
      ]);
    });

    it('attributes a change after an await to the one method in flight, as likely', async () => {
      const catalog = TestBed.inject(CatalogStore);
      const loaded = catalog.load('apples');
      TestBed.inject(Api).reply('apples', ['granny smith']);
      expect(await loaded).toBe(1);

      const [, change] = await seam.agent.entries([
        { kind: 'created' },
        { kind: 'change', store: 'catalog#1', cause: { confidence: 'likely', chain: 'catalog.load' } },
      ]);
      expect(await seam.agent.call('get_change', { id: change!.id })).toMatchObject({
        cause: { confidence: 'likely', chain: 'catalog.load', calls: [{ store: 'catalog#1', method: 'load', args: ['apples'] }] },
      });
    });

    it('keeps the chain that started the method, across stores', async () => {
      const restocked = TestBed.inject(ShelfStore).restock('fruit');
      TestBed.inject(Api).reply('fruit', ['pear']);
      await restocked;

      const [, , , change] = await seam.agent.entries([
        { kind: 'created', store: 'catalog#1' },
        { kind: 'created', store: 'shelf#1' },
        { kind: 'change', store: 'shelf#1', cause: { confidence: 'exact', chain: 'shelf.restock' } },
        { kind: 'change', store: 'catalog#1', cause: { confidence: 'likely', chain: 'shelf.restock > catalog.load' } },
      ]);
      expect(await seam.agent.call('get_change', { id: change!.id })).toMatchObject({
        cause: {
          calls: [
            { store: 'shelf#1', method: 'restock', args: ['fruit'] },
            { store: 'catalog#1', method: 'load', args: ['fruit'] },
          ],
        },
      });
    });

    it('marks a change while several methods are in flight ambiguous, listing every candidate', async () => {
      const catalog = TestBed.inject(CatalogStore);
      const api = TestBed.inject(Api);
      const loaded = catalog.load('apples');
      const featured = catalog.loadFeatured('pears');
      api.reply('pears', ['conference']);
      await featured;
      api.reply('apples', ['granny smith']);
      await loaded;

      const [, first] = await seam.agent.entries([
        { kind: 'created' },
        { kind: 'change', cause: { confidence: 'ambiguous', candidates: ['catalog.load', 'catalog.loadFeatured'] } },
        { kind: 'change', cause: { confidence: 'likely', chain: 'catalog.load' } },
      ]);
      expect(await seam.agent.call('get_change', { id: first!.id })).toMatchObject({
        cause: {
          confidence: 'ambiguous',
          candidates: [
            { chain: 'catalog.load', calls: [{ store: 'catalog#1', method: 'load', args: ['apples'] }] },
            { chain: 'catalog.loadFeatured', calls: [{ store: 'catalog#1', method: 'loadFeatured', args: ['pears'] }] },
          ],
        },
      });
      expect(await seam.agent.call('list_changes', { method: 'loadFeatured' })).toMatchObject([{ id: first!.id }]);
    });

    it('marks a change unknown once the methods have settled, whether they resolved or rejected', async () => {
      const catalog = TestBed.inject(CatalogStore);
      const api = TestBed.inject(Api);
      const loaded = catalog.load('apples');
      const featured = catalog.loadFeatured('pears');
      api.fail('apples');
      api.fail('pears');
      await expect(loaded).rejects.toThrow('apples failed');
      await expect(featured).rejects.toThrow('pears failed');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      patchState(catalog, { items: ['from outside'] });

      await seam.agent.entries([{ kind: 'created' }, { kind: 'change', cause: { confidence: 'unknown' } }]);
    });
  });

  describe('with rxMethod', () => {
    it('attributes a change in the synchronous part of the pipeline to the call, as exact', async () => {
      TestBed.inject(CatalogStore).searchNow('apples');
      TestBed.inject(Api).reply('apples', ['granny smith']);
      await settle();

      await seam.agent.entries([
        { kind: 'created' },
        { kind: 'change', paths: ['query'], cause: { confidence: 'exact', chain: 'catalog.searchNow' } },
        { kind: 'change', paths: ['items'], cause: { confidence: 'likely', chain: 'catalog.searchNow' } },
      ]);
    });

    it('never counts a call given an observable as in flight, since it lasts as long as its input', async () => {
      const catalog = TestBed.inject(CatalogStore);
      const queries = new Subject<string>();
      catalog.searchAll(queries, { injector: TestBed.inject(Injector) });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      queries.next('apples');
      TestBed.inject(Api).reply('apples', ['granny smith']);
      await settle();

      await seam.agent.entries([{ kind: 'created' }, { kind: 'change', cause: { confidence: 'unknown' } }]);
    });

    it('attributes a change in the pipeline to the one call still working, as likely', async () => {
      const catalog = TestBed.inject(CatalogStore);
      const api = TestBed.inject(Api);
      catalog.search('app');
      // The second search cancels the first, so only it is in flight.
      catalog.search('apples');
      api.reply('apples', ['granny smith']);
      await settle();

      const [, change] = await seam.agent.entries([
        { kind: 'created' },
        { kind: 'change', cause: { confidence: 'likely', chain: 'catalog.search' } },
      ]);
      expect(await seam.agent.call('get_change', { id: change!.id })).toMatchObject({
        cause: { confidence: 'likely', calls: [{ store: 'catalog#1', method: 'search', args: ['apples'] }] },
      });
    });

    it('marks a change while several calls are working ambiguous, listing every candidate', async () => {
      const catalog = TestBed.inject(CatalogStore);
      const api = TestBed.inject(Api);
      catalog.searchAll('apples');
      catalog.searchAll('pears');
      api.reply('pears', ['conference']);
      await settle();
      api.reply('apples', ['granny smith']);
      await settle();

      const [, first] = await seam.agent.entries([
        { kind: 'created' },
        { kind: 'change', cause: { confidence: 'ambiguous', candidates: ['catalog.searchAll', 'catalog.searchAll'] } },
        { kind: 'change', cause: { confidence: 'likely', chain: 'catalog.searchAll' } },
      ]);
      expect(await seam.agent.call('get_change', { id: first!.id })).toMatchObject({
        cause: {
          candidates: [
            { calls: [{ method: 'searchAll', args: ['apples'] }] },
            { calls: [{ method: 'searchAll', args: ['pears'] }] },
          ],
        },
      });
    });

    it('marks a change unknown once the calls have completed or errored', async () => {
      const catalog = TestBed.inject(CatalogStore);
      const api = TestBed.inject(Api);
      catalog.searchAll('apples');
      catalog.search('pears');
      api.reply('apples', ['granny smith']);
      // An error ends the rxMethod's pipeline, and rxjs reports it as unhandled.
      const onUnhandledError = config.onUnhandledError;
      config.onUnhandledError = () => undefined;
      try {
        api.fail('pears');
        // Once for the rejection to reach the pipeline, once for rxjs to report it.
        await settle();
        await settle();
      } finally {
        config.onUnhandledError = onUnhandledError;
      }
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      patchState(catalog, { items: ['from outside'] });

      await seam.agent.entries([
        { kind: 'created' },
        { kind: 'change', cause: { confidence: 'ambiguous' } },
        { kind: 'change', cause: { confidence: 'unknown' } },
      ]);
    });
  });
});
