import { Component } from '@angular/core';
import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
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

@Component({ template: 'products' })
class ProductsPage {}

interface Session {
  id: string;
  url: string | null;
  mostRecentlyActive: boolean;
  lastFocusedAt: string | null;
}

describe('the default session', () => {
  const seam = useSeamOne({ provide: false });

  beforeEach(() => {
    // jsdom's document always has focus; a tab starts in the background here,
    // so that only the focus a test gives it counts.
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Starts the app in this tab and returns its cart. */
  function openApp() {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: seam.daemon.url })] });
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

  it('is the tab focused last, not the busier one, and the result says which session answered', async () => {
    const firstCart = openApp();
    firstCart.add(1);
    await expect.poll(sessions).toHaveLength(1);
    const [first] = await sessions();
    // The person focuses the first tab: its window gains focus.
    window.dispatchEvent(new Event('focus'));
    await expect.poll(sessions).toMatchObject([{ id: first!.id, lastFocusedAt: expect.any(String) }]);

    // A second tab, never focused, keeps changing state after that.
    const second = openSecondTab();
    second.cart.add(2);
    second.cart.add(2);
    await expect.poll(sessions).toHaveLength(2);
    await expect
      .poll(async () => (await sessions()).find((session) => session.id !== first!.id))
      .toMatchObject({ lastFocusedAt: null });

    const { result, notes } = await seam.agent.callWithNotes('get_state', { store: 'cart', path: 'total' });
    expect(result).toBe(1);
    expect(notes).toEqual([
      `Answered from session ${first!.id} (${first!.url}), the most recently focused of 2 live sessions. Pass session to choose another; list_sessions lists them.`,
    ]);
    expect(await sessions()).toMatchObject(
      expect.arrayContaining([expect.objectContaining({ id: first!.id, mostRecentlyActive: true })]),
    );
    expect((await sessions()).filter((session) => session.mostRecentlyActive)).toHaveLength(1);

    // Naming the session is never a guess, so nothing is added.
    const named = await seam.agent.callWithNotes('get_state', { store: 'cart', path: 'total', session: first!.id });
    expect(named).toEqual({ result: 1, notes: [] });
    second.close();
  });

  it('becomes the tab that was focused when it connected', async () => {
    const firstCart = openApp();
    firstCart.add(1);
    await expect.poll(sessions).toHaveLength(1);
    const [first] = await sessions();

    vi.mocked(document.hasFocus).mockReturnValue(true);
    const second = openSecondTab();
    second.cart.add(2);
    await expect.poll(sessions).toHaveLength(2);
    firstCart.add(10);

    await expect.poll(() => seam.agent.call('get_state', { store: 'cart', path: 'total' })).toBe(2);
    const secondTab = (await sessions()).find((session) => session.id !== first!.id)!;
    const { notes } = await seam.agent.callWithNotes('list_stores');
    expect(notes).toEqual([
      `Answered from session ${secondTab.id} (${secondTab.url}), the most recently focused of 2 live sessions. Pass session to choose another; list_sessions lists them.`,
    ]);
    second.close();
  });

  it('says how many live sessions are still connected once a tab has closed', async () => {
    const firstCart = openApp();
    firstCart.add(1);
    await expect.poll(sessions).toHaveLength(1);
    const [first] = await sessions();
    window.dispatchEvent(new Event('focus'));
    await expect.poll(sessions).toMatchObject([{ id: first!.id, lastFocusedAt: expect.any(String) }]);

    const second = openSecondTab();
    second.cart.add(2);
    await expect.poll(sessions).toHaveLength(2);
    second.close();
    await expect
      .poll(async () => (await sessions()).find((session) => session.id !== first!.id))
      .toMatchObject({ connected: false });

    const { notes } = await seam.agent.callWithNotes('get_state', { store: 'cart', path: 'total' });
    expect(notes).toEqual([
      `Answered from session ${first!.id} (${first!.url}), the most recently focused of 2 live sessions, 1 of them connected. Pass session to choose another; list_sessions lists them.`,
    ]);
  });

  it('adds no notice with one tab open', async () => {
    openApp().add(1);
    await expect.poll(sessions).toHaveLength(1);

    await expect.poll(() => seam.agent.callWithNotes('get_state', { store: 'cart', path: 'total' })).toEqual({
      result: 1,
      notes: [],
    });
  });

  it('keeps the session\'s url at the page the tab navigated to', async () => {
    TestBed.configureTestingModule({
      providers: [provideWhyState({ url: seam.daemon.url }), provideRouter([{ path: 'products', component: ProductsPage }])],
    });
    TestBed.inject(CartStore).add(1);
    await expect.poll(sessions).toHaveLength(1);

    await TestBed.inject(Router).navigateByUrl('/products?sort=price');

    await expect.poll(sessions).toMatchObject([{ url: new URL('/products?sort=price', location.href).href }]);
  });
});
