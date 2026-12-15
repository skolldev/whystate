import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { linkTo, useSeamOne, type Link } from './testing/harness';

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

/** What the settings store keeps across page loads, as an app keeps it in `localStorage`. */
let savedTheme = 'night';

const SettingsStore = signalStore(
  { providedIn: 'root' },
  withState(() => ({ theme: savedTheme })),
  withMethods((store) => ({
    setTheme(theme: string): void {
      savedTheme = theme;
      patchState(store, { theme });
    },
  })),
  withWhyState('settings'),
);

const NoteStore = signalStore(withState({ text: '' }), withWhyState('note'));

@Component({ selector: 'app-note', template: '', providers: [NoteStore] })
class NoteComponent {
  readonly note = inject(NoteStore);
}

/** See `reconnect` in `offline.spec.ts`: a wait on the app's reconnect allows its longest backoff. */
const reconnect = { timeout: 20_000 };

describe('reloads', () => {
  const seam = useSeamOne({ provide: false });

  /** Starts the app in this tab and returns its cart. */
  function openApp(url = seam.daemon.url) {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url })] });
    return TestBed.inject(CartStore);
  }

  /** Reloads the tab: tears the app down and boots it again, keeping session storage. */
  function reload(url = seam.daemon.url) {
    TestBed.resetTestingModule();
    return openApp(url);
  }

  /** Opens the app, adds 1, reloads and adds 2: returns the entries up to the reloaded cart's change. */
  async function changeAndReload() {
    openApp().add(1);
    await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }]);
    reload().add(2);
    return seam.agent.entries([
      { store: 'cart#1', kind: 'created' },
      { store: 'cart#1', kind: 'change' },
      { kind: 'reload' },
      { store: 'cart#1', kind: 'destroyed' },
      { store: 'cart#2', kind: 'created' },
      { store: 'cart#2', kind: 'change' },
    ]);
  }

  it('lists the live instance, and the one from before the reload with includeDestroyed', async () => {
    await changeAndReload();

    expect(await seam.agent.call('list_stores')).toEqual([expect.objectContaining({ id: 'cart#2', name: 'cart', destroyedAt: null })]);
    expect(await seam.agent.call('list_stores', { includeDestroyed: true })).toMatchObject([
      { id: 'cart#1', name: 'cart', destroyedAt: expect.any(String) },
      { id: 'cart#2', name: 'cart', destroyedAt: null },
    ]);
    expect(await seam.agent.call('get_state', { store: 'cart', path: 'total' })).toBe(2);
  });

  it('follows a store name across reloads, to a change made before them', async () => {
    savedTheme = 'night';
    /** Opens the app in this tab and returns its settings, restored from the saved theme. */
    const openSettings = () => {
      TestBed.configureTestingModule({ providers: [provideWhyState({ url: seam.daemon.url })] });
      return TestBed.inject(SettingsStore);
    };
    const firstLoad = [
      { store: 'settings#1', kind: 'created' },
      { store: 'settings#1', kind: 'change' },
    ];
    const secondLoad = [...firstLoad, { kind: 'reload' }, { store: 'settings#1', kind: 'destroyed' }, { store: 'settings#2', kind: 'created' }];
    openSettings().setTheme('day');
    await seam.agent.entries(firstLoad);
    TestBed.resetTestingModule();
    openSettings();
    await seam.agent.entries(secondLoad);
    TestBed.resetTestingModule();
    expect(openSettings().theme()).toBe('day');
    const [, day] = await seam.agent.entries([
      ...secondLoad,
      { kind: 'reload' },
      { store: 'settings#2', kind: 'destroyed' },
      { store: 'settings#3', kind: 'created' },
    ]);

    // since: 0 is the start of the log, not an entry id.
    // eslint-disable-next-line no-restricted-syntax
    expect(await seam.agent.call('find_first', { store: 'settings', path: 'theme', equals: 'day', since: 0 })).toMatchObject({
      found: 'change',
      id: day!.id,
      cause: { confidence: 'exact', chain: 'settings.setTheme' },
    });
    expect(await seam.agent.call('list_stores')).toEqual([expect.objectContaining({ id: 'settings#3', destroyedAt: null })]);
  });

  it('finds a change made before the reload by the old id', async () => {
    const [, beforeReload] = await changeAndReload();

    expect(
      await seam.agent.call('find_first', { store: 'cart#1', path: 'total', equals: 1 }),
    ).toMatchObject({ found: 'change', id: beforeReload!.id, value: 1 });
  });

  it('names both instances when diff compares a name across the reload', async () => {
    const [, beforeReload] = await changeAndReload();

    expect(await seam.agent.call('diff', { store: 'cart', from: beforeReload!.id })).toEqual({
      fromStore: 'cart#1',
      toStore: 'cart#2',
      diff: [{ op: 'replace', path: 'total', before: 1, after: 2 }],
    });
  });

  it('ends only the instances still live when the tab reloads', async () => {
    openApp();
    TestBed.createComponent(NoteComponent).destroy();
    await seam.agent.entries([
      { store: 'cart#1', kind: 'created' },
      { store: 'note#1', kind: 'created' },
      { store: 'note#1', kind: 'destroyed' },
    ]);

    reload().add(2);

    await seam.agent.entries([
      { store: 'cart#1', kind: 'created' },
      { store: 'note#1', kind: 'created' },
      { store: 'note#1', kind: 'destroyed' },
      { kind: 'reload' },
      { store: 'cart#1', kind: 'destroyed' },
      { store: 'cart#2', kind: 'created' },
      { store: 'cart#2', kind: 'change' },
    ]);
  });

  describe('a reconnect without a reload', { timeout: 2 * reconnect.timeout }, () => {
    let link: Link | undefined;
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(async () => {
      TestBed.resetTestingModule();
      await link?.close();
      link = undefined;
      warn.mockRestore();
    });

    it('records no reload and keeps the instance id', async () => {
      link = await linkTo(seam.daemon.port);
      const cart = openApp(link.url);
      cart.add(1);
      await seam.agent.entries([{ kind: 'created' }, { kind: 'change' }]);

      link.cut();
      await expect.poll(() => warn).toHaveBeenCalled();
      cart.add(2);
      link.restore();

      await expect.poll(() => seam.agent.call('get_state', { store: 'cart', path: 'total' }), reconnect).toBe(3);
      expect(await seam.agent.call('list_entries')).toMatchObject({
        entries: [
          { kind: 'created', store: 'cart#1' },
          { kind: 'change', store: 'cart#1' },
          { kind: 'change', store: 'cart#1' },
        ],
      });
      expect(await seam.agent.call('list_stores')).toMatchObject([{ id: 'cart#1', destroyedAt: null }]);
    });
  });
});
