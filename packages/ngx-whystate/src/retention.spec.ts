import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, type, withMethods, withState } from '@ngrx/signals';
import { Dispatcher, event } from '@ngrx/signals/events';
import { provideWhyState, withWhyState } from './public-api';
import { ids, useSeamOne, type Entry } from './testing/harness';

/** A noisy store, as a timer drives one. */
const ClockStore = signalStore(
  { providedIn: 'root' },
  withState({ ticks: 0 }),
  withMethods((store) => ({
    tick(): void {
      patchState(store, (state) => ({ ticks: state.ticks + 1 }));
    },
  })),
  withWhyState('clock'),
);

/** A quiet store, changed once in a while. */
const SettingsStore = signalStore(
  { providedIn: 'root' },
  withState({ theme: 'light' }),
  withMethods((store, dispatcher = inject(Dispatcher)) => ({
    setTheme(theme: string): void {
      patchState(store, { theme });
    },
    open(): void {
      dispatcher.dispatch(settingsOpened());
    },
  })),
  withWhyState('settings'),
);

const ticked = event('[Clock] ticked');
const settingsOpened = event('[Settings] opened', type<void>());

describe('retention', () => {
  const seam = useSeamOne({ provide: false });

  async function openApp(maxEntries: number) {
    await seam.restart({ maxEntries });
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: seam.daemon.url })] });
  }

  describe('a noisy store next to a quiet one, cap 20', () => {
    /**
     * Settings is created and changed once, the clock ticks 25 times, settings
     * changes again and the clock ticks 25 more: 54 entries, 51 of the clock.
     */
    async function tickAround() {
      await openApp(20);
      const settings = TestBed.inject(SettingsStore);
      settings.setTheme('dark');
      const clock = TestBed.inject(ClockStore);
      for (let tick = 0; tick < 25; tick += 1) clock.tick();
      settings.setTheme('light');
      for (let tick = 0; tick < 25; tick += 1) clock.tick();
      // The log takes the expected shape before the last ticks arrive, which then
      // evict the oldest ones: wait for the last tick before reading the entries.
      await expect.poll(() => seam.agent.call('get_state', { store: 'clock' })).toEqual({ ticks: 50 });
      const entries = await seam.agent.entries([
        { store: 'settings#1', kind: 'created' },
        { store: 'settings#1', kind: 'change' },
        { store: 'settings#1', kind: 'change' },
        ...Array.from({ length: 17 }, () => ({ store: 'clock#1', kind: 'change' })),
      ]);
      const [created, dark, light, ...ticks] = entries as [Entry, Entry, Entry, ...Entry[]];
      return { entries, created, dark, light, ticks };
    }

    it("keeps the quiet store's entries, and the noisy store's newest", async () => {
      const { created, dark, light, ticks } = await tickAround();

      expect(await seam.agent.call('get_state', { store: 'clock', at: ticks[0]!.id })).toEqual({ ticks: 34 });
      expect(await seam.agent.call('get_state', { store: 'clock' })).toEqual({ ticks: 50 });
      // The clock's creation and its oldest 33 ticks were dropped, leaving gaps between the ids.
      expect(ticks[0]!.id).toBeGreaterThan(light.id + 1);
      expect(await seam.agent.call('list_changes', { store: 'settings' })).toMatchObject([
        { id: created.id, kind: 'created' },
        { id: dark.id, kind: 'change', paths: ['theme'] },
        { id: light.id, kind: 'change', paths: ['theme'] },
      ]);
    });

    it('lists the entries after a `since` in a gap, or at a time', async () => {
      const { entries, light, ticks } = await tickAround();

      expect(ids(await seam.agent.call('list_changes', { since: light.id }))).toEqual(ids(ticks));
      expect(ids(await seam.agent.call('list_changes', { since: light.id + 1 }))).toEqual(ids(ticks));
      expect(ids(await seam.agent.call('list_changes', { since: ticks[0]!.id - 1, limit: 2 }))).toEqual(ids(ticks.slice(0, 2)));
      // Everything runs synchronously, so any entry, settings' included, can share a millisecond with ticks[5].
      const sixthTick = ticks[5]!['time']!;
      expect(ids(await seam.agent.call('list_changes', { since: sixthTick }))).toEqual(
        ids(entries.filter((entry) => entry['time']! >= sixthTick)),
      );
    });

    it("gives each store's path_history from its own oldest entry", async () => {
      const { created, dark, light, ticks } = await tickAround();

      expect(await seam.agent.call('path_history', { store: 'settings', path: 'theme' })).toMatchObject([
        { id: created.id, kind: 'start', from: 'created', value: 'light' },
        { id: dark.id, kind: 'change', value: 'dark' },
        { id: light.id, kind: 'change', value: 'light' },
      ]);
      const clock = (await seam.agent.call('path_history', { store: 'clock', path: 'ticks' })) as Entry[];
      expect(clock[0]).toMatchObject({ id: ticks[0]!.id, kind: 'start', from: 'oldest', value: 34 });
      expect(clock.slice(1)).toMatchObject(ticks.slice(1).map((tick, index) => ({ id: tick.id, kind: 'change', value: 35 + index })));
    });

    it('finds the first change across the gaps', async () => {
      const { light, ticks } = await tickAround();

      expect(await seam.agent.call('find_first', { store: 'settings', path: 'theme', condition: { type: 'equals', value: 'light' }, since: light.id - 1 })).toMatchObject({
        found: 'change',
        id: light.id,
      });
      expect(await seam.agent.call('find_first', { store: 'clock', path: 'ticks', condition: { type: 'equals', value: 40 } })).toMatchObject({
        found: 'change',
        id: ticks[6]!.id,
      });
      // A `since` dropped before the clock's oldest entry is the same as none.
      expect(await seam.agent.call('find_first', { store: 'clock', path: 'ticks', condition: { type: 'equals', value: 34 }, since: light.id + 1 })).toMatchObject({
        found: 'already true',
        id: ticks[0]!.id,
        from: 'oldest',
      });
    });

    it('answers get_state with `at` and diff across the gaps', async () => {
      const { created, dark, ticks } = await tickAround();
      const newest = ticks.at(-1)!;

      expect(await seam.agent.call('get_state', { store: 'settings', at: dark.id })).toEqual({ theme: 'dark' });
      expect(await seam.agent.call('get_state', { store: 'settings', at: newest.id })).toEqual({ theme: 'light' });
      expect(await seam.agent.call('get_state', { store: 'clock', at: ticks[3]!.id })).toEqual({ ticks: 37 });
      expect(await seam.agent.call('diff', { store: 'settings', at1: created.id, at2: newest.id })).toEqual({
        store: 'settings#1',
        diff: [],
      });
      expect(await seam.agent.call('diff', { store: 'settings', at1: dark.id })).toEqual({
        store: 'settings#1',
        diff: [{ op: 'replace', path: 'theme', before: 'dark', after: 'light' }],
      });
      expect(await seam.agent.call('diff', { store: 'clock', at1: ticks[0]!.id, at2: newest.id })).toEqual({
        store: 'clock#1',
        diff: [{ op: 'replace', path: 'ticks', before: 34, after: 50 }],
      });
    });

    it('refuses an entry that was dropped, or a point the store has no state for', async () => {
      const { light, ticks } = await tickAround();

      const dropped = ticks[0]!.id - 1;
      expect(await seam.agent.callError('get_change', { id: dropped })).toContain(`#${dropped} has been dropped from the log`);
      expect(await seam.agent.callError('get_state', { store: 'clock', at: dropped })).toContain(
        `The oldest entry of clock still in the log is #${ticks[0]!.id}.`,
      );
      // The settings change is still in the log, but the clock's state then is not.
      expect(await seam.agent.callError('get_state', { store: 'clock', at: light.id })).toContain(
        `its state is known only from #${ticks[0]!.id}`,
      );
      expect(await seam.agent.callError('diff', { store: 'clock', at1: light.id })).toContain(`its state is known only from #${ticks[0]!.id}`);
    });

    it('exports and imports the log with its gaps', async () => {
      const { light, ticks } = await tickAround();
      const answers = async (session?: string) => {
        const inSession = session === undefined ? {} : { session };
        return {
          entries: await seam.agent.call('list_changes', inSession),
          clock: await seam.agent.call('path_history', { store: 'clock', path: 'ticks', ...inSession }),
          settings: await seam.agent.call('path_history', { store: 'settings', path: 'theme', ...inSession }),
          since: await seam.agent.call('list_changes', { since: light.id + 1, ...inSession }),
          at: await seam.agent.call('get_state', { store: 'clock', at: ticks[2]!.id, ...inSession }),
          unknown: await seam.agent.callError('get_state', { store: 'clock', at: light.id, ...inSession }),
        };
      };
      const live = await answers();
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'whystate-retention-')));
      try {
        const { path } = (await seam.agent.call('export_session', { path: join(dir, 'gaps.whystate.json') })) as { path: string };
        const { session } = (await seam.agent.call('import_session', { path })) as { session: string };

        expect(await answers(session)).toEqual(live);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("evicts only the entries of an event type dispatched in a loop", async () => {
    await openApp(20);
    const settings = TestBed.inject(SettingsStore);
    settings.open();
    const dispatcher = TestBed.inject(Dispatcher);
    for (let tick = 0; tick < 30; tick += 1) dispatcher.dispatch(ticked());

    // The settings entries survive; of the ticks, only the newest 18 are left.
    await seam.agent.entries([
      { store: 'settings#1', kind: 'created' },
      { kind: 'event', event: '[Settings] opened' },
      ...Array.from({ length: 18 }, () => ({ kind: 'event', event: '[Clock] ticked' })),
    ]);
  });
});
