import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { connectAgent, startDaemon, type Agent, type Daemon } from './testing/harness';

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
  let daemon: Daemon;
  let agent: Agent;

  beforeEach(async () => {
    // Each test starts as a fresh browser tab.
    sessionStorage.clear();
    daemon = await startDaemon();
    agent = await connectAgent(daemon.port);
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await agent?.close();
    await daemon?.stop();
  });

  /** Starts the app in this tab and returns its cart. */
  function openApp(url = daemon.url) {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url })] });
    return TestBed.inject(CartStore);
  }

  /** Starts the same app in a second browser tab, with its own session. */
  function openSecondTab() {
    // A new tab starts with empty session storage; the first tab keeps its own.
    const firstTabStorage = Object.entries(sessionStorage);
    sessionStorage.clear();
    const tab = createEnvironmentInjector(
      [provideWhyState({ url: daemon.url }), CartStore],
      TestBed.inject(EnvironmentInjector),
    );
    sessionStorage.clear();
    for (const [key, value] of firstTabStorage) sessionStorage.setItem(key, value);
    return { cart: tab.get(CartStore), close: () => tab.destroy() };
  }

  async function sessions(): Promise<Session[]> {
    return (await agent.call('list_sessions')) as Session[];
  }

  it('gives two tabs two sessions, and shows which was most recently active', async () => {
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

  it('answers every tool from the most recently active session, or from the one asked for', async () => {
    const firstCart = openApp();
    firstCart.add(1);
    await expect.poll(sessions).toHaveLength(1);
    const [first] = await sessions();
    const second = openSecondTab();
    second.cart.add(2);
    second.cart.add(2);
    await expect.poll(() => agent.call('get_state', { store: 'cart', path: 'total' })).toBe(4);

    expect(await agent.call('list_stores')).toMatchObject([{ store: 'cart#1' }]);
    expect(await agent.call('list_changes')).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, kind: 'change' },
      { id: 3, kind: 'change' },
    ]);
    expect(await agent.call('get_change', { id: 3 })).toMatchObject({ diff: [{ path: 'total', before: 2, after: 4 }] });
    expect(await agent.call('get_state', { store: 'cart', at: 2, path: 'total' })).toBe(2);

    const session = first!.id;
    expect(await agent.call('list_stores', { session })).toMatchObject([{ store: 'cart#1' }]);
    expect(await agent.call('list_changes', { session })).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, kind: 'change' },
    ]);
    expect(await agent.call('get_change', { id: 2, session })).toMatchObject({ diff: [{ path: 'total', before: 0, after: 1 }] });
    expect(await agent.call('get_state', { store: 'cart', path: 'total', session })).toBe(1);
    expect(await agent.callError('get_change', { id: 3, session })).toContain('No entry #3');
    expect(await agent.callError('list_stores', { session: 'no-such-tab' })).toContain('No session no-such-tab');
    second.close();
  });

  it('continues the same session when the tab reloads', async () => {
    openApp().add(1);
    await expect.poll(sessions).toMatchObject([{ connected: true }]);

    // A reload tears the app down and boots it again in the same tab.
    TestBed.resetTestingModule();
    await expect.poll(sessions).toMatchObject([{ connected: false }]);
    openApp().add(2);

    await expect.poll(() => agent.call('get_state', { store: 'cart', path: 'total' })).toBe(2);
    expect(await sessions()).toMatchObject([{ connected: true }]);
    expect(await sessions()).toHaveLength(1);
    // The reloaded app's store is a new instance with the same id, in the same log.
    expect(await agent.call('list_changes')).toMatchObject([
      { id: 1, store: 'cart#1', kind: 'created' },
      { id: 2, store: 'cart#1', kind: 'change' },
      { id: 3, store: 'cart#1', kind: 'created' },
      { id: 4, store: 'cart#1', kind: 'change' },
    ]);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: 2 })).toBe(1);
  });

  it('keeps the daemon and its history when the MCP server restarts', async () => {
    openApp().add(1);
    await expect.poll(() => agent.call('list_changes')).toMatchObject([{ kind: 'created' }, { id: 2, kind: 'change' }]);

    await agent.close();
    agent = await connectAgent(daemon.port);

    expect(await agent.call('list_changes')).toMatchObject([{ kind: 'created' }, { id: 2, kind: 'change' }]);
    expect(await agent.call('get_state', { store: 'cart', path: 'total' })).toBe(1);
  });
});
