import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { useSeamOne } from './testing/harness';

const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ total: 0 }),
  withMethods((store) => ({
    add(price: number): void {
      patchState(store, (state) => ({ total: state.total + price }));
    },
  })),
  withWhyState('cart'),
);

interface Session {
  id: string;
  connected: boolean;
  mostRecentlyActive: boolean;
}

describe('sessions', () => {
  const seam = useSeamOne({ provide: false });

  beforeEach(() => {
    // jsdom's document always has focus. Here no tab ever gets it, so the
    // default is the most recently active one; default-session.spec.ts covers focus.
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Starts the app in this tab and returns its cart. */
  function openApp(url = seam.daemon.url) {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url })] });
    return TestBed.inject(CartStore);
  }

  /** Starts the same app in a second browser tab, with its own session. */
  function openSecondTab() {
    // A new tab starts with empty session storage; the first tab keeps its own.
    const firstTabStorage = Object.entries(sessionStorage);
    sessionStorage.clear();
    const tab = createEnvironmentInjector(
      [provideWhyState({ url: seam.daemon.url }), CartStore],
      TestBed.inject(EnvironmentInjector),
    );
    sessionStorage.clear();
    for (const [key, value] of firstTabStorage) sessionStorage.setItem(key, value);
    return { cart: tab.get(CartStore), close: () => tab.destroy() };
  }

  async function sessions(): Promise<Session[]> {
    return (await seam.agent.call('list_sessions')) as Session[];
  }

  it('gives two tabs two sessions, and with neither focused, shows which was most recently active', async () => {
    const firstCart = openApp();
    firstCart.add(1);
    await expect.poll(sessions).toHaveLength(1);
    const [first] = await sessions();

    const second = openSecondTab();
    second.cart.add(2);
    await expect.poll(sessions).toHaveLength(2);
    await expect.poll(sessions).toMatchObject([
      { connected: true, mostRecentlyActive: true },
      { id: first!.id, connected: true, mostRecentlyActive: false },
    ]);

    firstCart.add(10);
    await expect.poll(sessions).toMatchObject([
      { id: first!.id, mostRecentlyActive: true },
      { mostRecentlyActive: false },
    ]);
    second.close();
  });

  it('answers every tool, with no tab focused, from the most recently active session, or from the one asked for', async () => {
    const firstCart = openApp();
    firstCart.add(1);
    await expect.poll(sessions).toHaveLength(1);
    const [first] = await sessions();
    const second = openSecondTab();
    second.cart.add(2);
    second.cart.add(2);
    await expect.poll(() => seam.agent.call('get_state', { store: 'cart', path: 'total' })).toBe(4);

    expect(await seam.agent.call('list_stores')).toMatchObject([{ store: 'cart#1' }]);
    const [, secondFirst, secondLast] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change' },
      { kind: 'change' },
    ]);
    expect(await seam.agent.call('get_change', { id: secondLast!.id })).toMatchObject({
      diff: [{ path: 'total', before: 2, after: 4 }],
    });
    expect(await seam.agent.call('get_state', { store: 'cart', at: secondFirst!.id, path: 'total' })).toBe(2);

    const session = first!.id;
    expect(await seam.agent.call('list_stores', { session })).toMatchObject([{ store: 'cart#1' }]);
    const [, firstChange] = await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }], { session });
    expect(await seam.agent.call('get_change', { id: firstChange!.id, session })).toMatchObject({
      diff: [{ path: 'total', before: 0, after: 1 }],
    });
    expect(await seam.agent.call('get_state', { store: 'cart', path: 'total', session })).toBe(1);
    // The first tab's log is shorter, so the second tab's newest id isn't in it.
    expect(await seam.agent.callError('get_change', { id: secondLast!.id, session })).toContain(
      `No entry #${secondLast!.id}`,
    );
    expect(await seam.agent.callError('list_stores', { session: 'no-such-tab' })).toContain('No session no-such-tab');
    second.close();
  });

  it('continues the same session when the tab reloads', async () => {
    openApp().add(1);
    await expect.poll(sessions).toMatchObject([{ connected: true }]);

    // A reload tears the app down and boots it again in the same tab.
    TestBed.resetTestingModule();
    await expect.poll(sessions).toMatchObject([{ connected: false }]);
    openApp().add(2);

    await expect.poll(() => seam.agent.call('get_state', { store: 'cart', path: 'total' })).toBe(2);
    expect(await sessions()).toMatchObject([{ connected: true }]);
    expect(await sessions()).toHaveLength(1);
    // The reload is recorded in the same log, and ends the instance that died
    // with the old page. The reloaded app's store continues the numbering.
    const [, beforeReload] = await seam.agent.entries([
      { store: 'cart#1', kind: 'created' },
      { store: 'cart#1', kind: 'change' },
      { kind: 'reload' },
      { store: 'cart#1', kind: 'destroyed' },
      { store: 'cart#2', kind: 'created' },
      { store: 'cart#2', kind: 'change' },
    ]);
    expect(await seam.agent.call('get_state', { store: 'cart#1', path: 'total', at: beforeReload!.id })).toBe(1);
    expect(await seam.agent.call('path_history', { store: 'cart#1', path: 'total' })).toMatchObject([
      { kind: 'start', from: 'created', value: 0 },
      { kind: 'change', id: beforeReload!.id, value: 1 },
    ]);
  });

  it('keeps the daemon and its history when the MCP server restarts', async () => {
    openApp().add(1);
    const before = await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }]);

    await seam.reconnectAgent();

    expect(await seam.agent.call('list_changes')).toEqual(before);
    expect(await seam.agent.call('get_state', { store: 'cart', path: 'total' })).toBe(1);
  });
});
