/**
 * Writes seam 3's fixtures: drives seam 1 stores, exports each session with
 * `export_session`, and saves the export under `packages/whystate/test/fixtures/`.
 * Run it with `pnpm fixtures` from the repo root, then review the fixtures' diff.
 *
 * It isn't a spec: it runs under `ng test` only because seam 1's stores need
 * Angular, and `pnpm test` skips it, as it matches no `*.spec.ts`.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Component, Injectable, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, type, withMethods, withState } from '@ngrx/signals';
import { eventGroup, injectDispatch, on, withReducer } from '@ngrx/signals/events';
import { causedBy, provideWhyState, withWhyState } from '../public-api';
import type { SessionExport } from 'whystate/src/sessions.ts';
import { connectAgent, startDaemon, type Agent, type Daemon } from '../testing/harness';

const fixtures = join(dirname(createRequire(import.meta.url).resolve('whystate/package.json')), 'test', 'fixtures');

/** A fake backend whose replies the generator sends, so it decides when async work finishes. */
@Injectable({ providedIn: 'root' })
class Api {
  readonly #pending = new Map<string, (value: number) => void>();

  get(key: string): Promise<number> {
    return new Promise((resolve) => this.#pending.set(key, resolve));
  }

  reply(key: string, value: number): void {
    this.#pending.get(key)!(value);
    this.#pending.delete(key);
  }
}

interface Item {
  name: string;
  price: number;
  tags: Set<string>;
}

interface Customer {
  name: string;
  address: { city: string; zip: string };
}

const CartStore = signalStore(
  { providedIn: 'root', protectedState: false },
  withState({
    items: [] as Item[],
    total: 0,
    customer: null as Customer | null,
    discounts: new Map<string, number>(),
    placedAt: null as Date | null,
    shipping: 0,
    handling: 0,
  }),
  withMethods((store, api = inject(Api)) => ({
    addItem(name: string, price: number, tags: string[] = []): void {
      patchState(store, (state) => ({ items: [...state.items, { name, price, tags: new Set(tags) }] }));
      patchState(store, (state) => ({ total: state.total + price }));
    },
    tagItem(index: number, tag: string): void {
      patchState(store, (state) => ({
        items: state.items.map((item, at) => (at === index ? { ...item, tags: new Set(item.tags).add(tag) } : item)),
      }));
    },
    setCustomer(customer: Customer): void {
      patchState(store, { customer });
    },
    moveTo(city: string): void {
      patchState(store, (state) => ({ customer: { ...state.customer!, address: { ...state.customer!.address, city } } }));
    },
    clearCustomer(): void {
      patchState(store, { customer: null });
    },
    applyDiscount(code: string, rate: number): void {
      patchState(store, (state) => ({ discounts: new Map(state.discounts).set(code, rate) }));
      patchState(store, (state) => ({ total: state.total * (1 - rate) }));
    },
    place(at: Date): void {
      patchState(store, { placedAt: at });
    },
    async quoteShipping(city: string): Promise<void> {
      patchState(store, { shipping: await api.get(city) });
    },
    async quoteHandling(city: string): Promise<void> {
      patchState(store, { handling: await api.get(`handling ${city}`) });
    },
  })),
  withWhyState('cart'),
);

const NoteStore = signalStore(
  withState({ text: '', pinned: false }),
  withMethods((store) => ({
    write(text: string): void {
      patchState(store, { text });
    },
    pin(): void {
      patchState(store, { pinned: true });
    },
  })),
  withWhyState('note'),
);

interface Product {
  name: string;
  description: string;
}

const catalogEvents = eventGroup({
  source: 'Catalog',
  events: { imported: type<{ products: Product[] }>() },
});

/** A store whose state is several times the response cap: each of its large values alone is over it. */
const CatalogStore = signalStore(
  { providedIn: 'root', protectedState: false },
  withState({ products: [] as Product[], notes: '', ticks: 0 }),
  withReducer(on(catalogEvents.imported, ({ payload }) => ({ products: payload.products }))),
  withMethods((store) => ({
    load(products: Product[]): void {
      patchState(store, { products });
    },
    rename(index: number, name: string): void {
      patchState(store, (state) => ({ products: state.products.map((product, at) => (at === index ? { ...product, name } : product)) }));
    },
    write(notes: string): void {
      patchState(store, { notes });
    },
    tick(): void {
      patchState(store, (state) => ({ ticks: state.ticks + 1 }));
    },
  })),
  withWhyState('catalog'),
);

/** What the settings store keeps across page loads, as an app keeps it in `localStorage`. */
let saved = { theme: 'night' };

const SettingsStore = signalStore(
  { providedIn: 'root' },
  // Each page load restores the saved theme; the panel starts closed.
  withState(() => ({ theme: saved.theme, panel: 'closed' })),
  withMethods((store) => ({
    setTheme(theme: string): void {
      saved = { theme };
      patchState(store, { theme });
    },
    openPanel(): void {
      patchState(store, { panel: 'open' });
    },
  })),
  withWhyState('settings'),
);

@Component({ selector: 'app-note', template: '', providers: [NoteStore] })
class NoteComponent {
  readonly note = inject(NoteStore);
}

/** Lets pending promise callbacks and the app's messages run. */
const settle = () => new Promise((resolve) => setTimeout(resolve));

describe('seam 3 fixtures', () => {
  let daemon: Daemon;
  let agent: Agent;
  let dir: string;

  async function open(options: { maxEntries?: number; snapshotEvery?: number } = {}) {
    sessionStorage.clear();
    daemon = await startDaemon({ maxEntries: options.maxEntries });
    agent = await connectAgent(daemon.port);
    TestBed.configureTestingModule({
      providers: [provideWhyState({ url: daemon.url, snapshotEvery: options.snapshotEvery })],
    });
  }

  /**
   * Exports the session once the newest entry in its log matches `last`, the
   * last thing the fixture's case does, and saves it as the fixture `name`, made stable.
   */
  async function save(name: string, last: Record<string, unknown>) {
    await expect
      .poll(async () => ((await agent.call('list_entries', { limit: 1 })) as { entries: unknown[] }).entries.at(-1))
      .toMatchObject(last);
    const { path } = (await agent.call('export_session', { path: join(dir, `${name}.json`) })) as { path: string };
    const document = stabilize(JSON.parse(readFileSync(path, 'utf8')) as SessionExport, name);
    writeFileSync(join(fixtures, `${name}.whystate.json`), `${JSON.stringify(document, null, 2)}\n`);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'whystate-fixtures-'));
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await agent?.close();
    await daemon?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('shop: every kind of value and cause, several store instances, the whole log', async () => {
    await open();
    const cart = TestBed.inject(CartStore);
    const api = TestBed.inject(Api);

    // Arrays, and Sets inside them.
    cart.addItem('apple', 3, ['fruit']);
    cart.addItem('pear', 4);
    cart.tagItem(1, 'ripe');
    // Nested paths, and null.
    cart.setCustomer({ name: 'Ada', address: { city: 'Berlin', zip: '10115' } });
    cart.moveTo('Paris');
    cart.clearCustomer();
    cart.setCustomer({ name: 'Ada', address: { city: 'Rome', zip: '00118' } });
    // A Map, and NaN.
    cart.applyDiscount('WELCOME', 0.5);
    cart.applyDiscount('BROKEN', Number('n/a'));
    // A Date.
    cart.place(new Date('2026-12-13T10:00:00.000Z'));

    // Several instances of one store: note#1 is destroyed, note#2 is alive.
    const first = TestBed.createComponent(NoteComponent);
    first.componentInstance.note.write('ring twice');
    first.destroy();
    const second = TestBed.createComponent(NoteComponent);
    second.componentInstance.note.write('leave at the door');
    // A causedBy label in the chain.
    causedBy('pin shortcut', () => second.componentInstance.note.pin());

    // likely: one async method in flight.
    const shipping = cart.quoteShipping('Rome');
    await settle();
    api.reply('Rome', 5);
    await shipping;
    // ambiguous: two async methods in flight.
    const shippingAgain = cart.quoteShipping('Milan');
    const handling = cart.quoteHandling('Milan');
    await settle();
    api.reply('handling Milan', 2);
    await handling;
    api.reply('Milan', 7);
    await shippingAgain;
    // unknown: a change made outside any store method.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    patchState(cart, { shipping: 0 });
    warn.mockRestore();

    await save('shop', { store: 'cart#1', kind: 'change', paths: ['shipping'], cause: { confidence: 'unknown' } });
  });

  it('reloads: a store followed across a reload, and two instances of one store alive at once', async () => {
    saved = { theme: 'night' };
    await open();
    const settings = TestBed.inject(SettingsStore);
    settings.setTheme('day');
    settings.openPanel();
    // Two note instances alive at once, both ended by the reload.
    const first = TestBed.createComponent(NoteComponent);
    const second = TestBed.createComponent(NoteComponent);
    first.componentInstance.note.write('ring twice');
    second.componentInstance.note.write('leave at the door');
    await expect
      .poll(async () => ((await agent.call('list_entries', { limit: 1 })) as { entries: unknown[] }).entries.at(-1))
      .toMatchObject({ store: 'note#2', kind: 'change' });

    // The tab reloads: the app boots again in the same tab, and settings#2 starts with the saved theme.
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: daemon.url })] });
    TestBed.inject(SettingsStore).setTheme('dusk');

    await save('reloads', { store: 'settings#2', kind: 'change', paths: ['theme'] });
  });

  it('capped: a log that has dropped its oldest entries to the cap', async () => {
    await open({ maxEntries: 6, snapshotEvery: 3 });
    const cart = TestBed.inject(CartStore);
    for (const [name, price] of [['apple', 3], ['pear', 4], ['plum', 5], ['fig', 6]] as const) cart.addItem(name, price);

    await save('capped', { store: 'cart#1', kind: 'change', paths: ['total'], cause: { confidence: 'exact', chain: 'cart.addItem' } });
  });

  it('large: a store whose state, values, arguments and payloads are over the response cap, and a log longer than one response', async () => {
    // No periodic snapshots: each would repeat the whole large state.
    await open({ snapshotEvery: 1000 });
    const catalog = TestBed.inject(CatalogStore);
    const products = (version: number) =>
      Array.from({ length: 40 }, (_, index) => ({ name: `product ${index}`, description: `v${version} ${'lorem ipsum '.repeat(45)}` }));

    // A large event payload, and a change it caused.
    TestBed.runInInjectionContext(() => injectDispatch(catalogEvents)).imported({ products: products(1) });
    // A large argument, and a large value before and after.
    catalog.load(products(2));
    // Changes inside a large value.
    catalog.rename(0, 'first');
    // A single string over the cap.
    catalog.write('notes '.repeat(4000));
    // More small changes than one response holds.
    for (let tick = 0; tick < 130; tick += 1) catalog.tick();

    await save('large', { store: 'catalog#1', kind: 'change', paths: ['ticks'], cause: { confidence: 'exact', chain: 'catalog.tick' } });
  });
});

/**
 * Rewrites what changes on every run, so that regenerating unchanged fixtures
 * leaves no diff: the session id, the times (entry `n` happens `n` seconds
 * after the session starts), the stacks, which name the paths of this
 * checkout, and the whystate version, which each release bumps.
 */
function stabilize(document: SessionExport, name: string): SessionExport {
  const start = Date.parse('2026-12-13T09:00:00.000Z');
  const timeOf = (entry: number) => start + entry * 1000;
  return {
    ...document,
    whystateVersion: '0.0.0',
    exportedAt: new Date(timeOf(document.session.lastEntryId + 1)).toISOString(),
    session: { ...document.session, id: `fixture-${name}`, firstSeenAt: start, lastActiveAt: timeOf(document.session.lastEntryId) },
    instances: document.instances.map((instance) => ({
      ...instance,
      createdAt: timeOf(instance.createdEntry),
      ...(instance.destroyedEntry === undefined ? {} : { destroyedAt: timeOf(instance.destroyedEntry) }),
    })),
    entries: document.entries.map((entry) => ({
      ...entry,
      time: timeOf(entry.id),
      ...('stack' in entry ? { stack: 'Error\n    at fixture' } : {}),
    })),
  };
}
