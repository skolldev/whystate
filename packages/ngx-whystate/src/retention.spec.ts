import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, type, withMethods, withState } from '@ngrx/signals';
import { Dispatcher, event } from '@ngrx/signals/events';
import { causedBy, provideWhyState, withWhyState } from './public-api';
import { ids, useSeamOne, type Entry } from './testing/harness';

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

const FleetStore = signalStore(
  { providedIn: 'root' },
  withState({ fuel: 100, launched: 0 }),
  withMethods((store) => ({
    applyTelemetry(): void {
      patchState(store, (state) => ({ fuel: state.fuel - 1 }));
    },
    refuel(): void {
      patchState(store, { fuel: 100 });
    },
    launch(): void {
      patchState(store, (state) => ({ launched: state.launched + 1 }));
    },
  })),
  withWhyState('fleet'),
);

const ticked = event('[Clock] ticked');
const settingsOpened = event('[Settings] opened', type<void>());

describe('retention', () => {
  const seam = useSeamOne({ provide: false });

  async function openApp(maxEntries: number, snapshotEvery?: number) {
    await seam.restart({ maxEntries });
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: seam.daemon.url, snapshotEvery })] });
  }

  describe('a noisy store next to a quiet one, cap 20', () => {
    async function tickAround() {
      await openApp(20);
      const settings = TestBed.inject(SettingsStore);
      settings.setTheme('dark');
      const clock = TestBed.inject(ClockStore);
      for (let tick = 0; tick < 25; tick += 1) clock.tick();
      settings.setTheme('light');
      for (let tick = 0; tick < 25; tick += 1) clock.tick();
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
      expect(ticks[0]!.id).toBeGreaterThan(light.id + 1);
      expect(await seam.agent.call('list_entries', { store: 'settings' })).toMatchObject({
        total: 3,
        entries: [
          { id: created.id, kind: 'created' },
          { id: dark.id, kind: 'change', paths: ['theme'] },
          { id: light.id, kind: 'change', paths: ['theme'] },
        ],
      });
    });

    it('lists the entries after a `since` in a gap, or at a time', async () => {
      const { entries, light, ticks } = await tickAround();

      expect(ids(await seam.agent.call('list_entries', { since: light.id }))).toEqual(ids(ticks));
      expect(ids(await seam.agent.call('list_entries', { since: light.id + 1 }))).toEqual(ids(ticks));
      expect(ids(await seam.agent.call('list_entries', { since: ticks[0]!.id - 1, limit: 2 }))).toEqual(ids(ticks.slice(0, 2)));
      const sixthTick = ticks[5]!['time']!;
      expect(ids(await seam.agent.call('list_entries', { since: sixthTick }))).toEqual(
        ids(entries.filter((entry) => entry['time']! >= sixthTick)),
      );
    });

    it("gives each store's path_history from its own oldest entry", async () => {
      const { created, dark, light, ticks } = await tickAround();

      expect(await seam.agent.call('path_history', { store: 'settings', path: 'theme' })).toMatchObject({
        items: [
          { id: created.id, kind: 'created', value: 'light' },
          { id: dark.id, kind: 'change', value: 'dark' },
          { id: light.id, kind: 'change', value: 'light' },
        ],
      });
      const clock = ((await seam.agent.call('path_history', { store: 'clock', path: 'ticks' })) as { items: Entry[] }).items;
      expect(clock[0]).toMatchObject({ id: ticks[0]!.id - 1, kind: 'log start', value: 33 });
      expect(clock.slice(1)).toMatchObject(ticks.map((tick, index) => ({ id: tick.id, kind: 'change', value: 34 + index })));
    });

    it('finds the first change across the gaps', async () => {
      const { light, ticks } = await tickAround();

      expect(await seam.agent.call('find_first', { store: 'settings', path: 'theme', equals: 'light', since: light.id - 1 })).toMatchObject({
        found: 'change',
        id: light.id,
      });
      expect(await seam.agent.call('find_first', { store: 'clock', path: 'ticks', equals: 40 })).toMatchObject({
        found: 'change',
        id: ticks[6]!.id,
      });
      expect(await seam.agent.call('find_first', { store: 'clock', path: 'ticks', equals: 33, since: light.id + 1 })).toMatchObject({
        found: 'already true',
        id: ticks[0]!.id - 1,
        from: 'log start',
      });
    });

    it('answers get_state with `at` and diff across the gaps', async () => {
      const { created, dark, ticks } = await tickAround();
      const newest = ticks.at(-1)!;

      expect(await seam.agent.call('get_state', { store: 'settings', at: dark.id })).toEqual({ theme: 'dark' });
      expect(await seam.agent.call('get_state', { store: 'settings', at: newest.id })).toEqual({ theme: 'light' });
      expect(await seam.agent.call('get_state', { store: 'clock', at: ticks[3]!.id })).toEqual({ ticks: 37 });
      expect(await seam.agent.call('diff', { store: 'settings', from: created.id, to: newest.id })).toEqual({
        store: 'settings#1',
        diff: [],
      });
      expect(await seam.agent.call('diff', { store: 'settings', from: dark.id })).toEqual({
        store: 'settings#1',
        diff: [{ op: 'replace', path: 'theme', before: 'dark', after: 'light' }],
      });
      expect(await seam.agent.call('diff', { store: 'clock', from: ticks[0]!.id, to: newest.id })).toEqual({
        store: 'clock#1',
        diff: [{ op: 'replace', path: 'ticks', before: 34, after: 50 }],
      });
    });

    it('refuses an entry that was dropped, or a point the store has no state for', async () => {
      const { light, ticks } = await tickAround();

      const dropped = ticks[0]!.id - 1;
      expect(await seam.agent.callError('get_entry', { id: dropped })).toContain(`#${dropped} was dropped from the log`);
      expect(await seam.agent.call('get_state', { store: 'clock', at: dropped })).toEqual({ ticks: 33 });
      expect(await seam.agent.call('get_state', { store: 'settings', at: dropped })).toEqual({ theme: 'light' });
      const unknown = await seam.agent.callError('get_state', { store: 'clock', at: light.id });
      expect(unknown).toContain(`Pass #${dropped} or later`);
      expect(await seam.agent.callError('diff', { store: 'clock', from: light.id })).toBe(unknown);
    });

    it('exports and imports the log with its gaps', async () => {
      const { light, ticks } = await tickAround();
      const answers = async (session?: string) => {
        const inSession = session === undefined ? {} : { session };
        return {
          entries: await seam.agent.call('list_entries', inSession),
          clock: await seam.agent.call('path_history', { store: 'clock', path: 'ticks', ...inSession }),
          settings: await seam.agent.call('path_history', { store: 'settings', path: 'theme', ...inSession }),
          since: await seam.agent.call('list_entries', { since: light.id + 1, ...inSession }),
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

  describe('a store both a timer and the user change, cap 20', () => {
    async function fly() {
      await openApp(20, 7);
      const fleet = TestBed.inject(FleetStore);
      const telemetry = (times: number) => {
        for (let time = 0; time < times; time += 1) causedBy('telemetry timer', () => fleet.applyTelemetry());
      };
      telemetry(5);
      causedBy('ship inspector', () => fleet.refuel());
      telemetry(30);
      fleet.launch();
      telemetry(30);
      await expect.poll(() => seam.agent.call('get_state', { store: 'fleet' })).toEqual({ fuel: 40, launched: 1 });
      const telemetryChange = { store: 'fleet#1', kind: 'change', cause: { chain: 'telemetry timer > fleet.applyTelemetry' } };
      const entries = await seam.agent.entries([
        { store: 'fleet#1', kind: 'change', cause: { chain: 'ship inspector > fleet.refuel' } },
        { store: 'fleet#1', kind: 'change', cause: { chain: 'fleet.launch' } },
        ...Array.from({ length: 18 }, () => telemetryChange),
      ]);
      const [refuel, launch, ...ticks] = entries as [Entry, Entry, ...Entry[]];
      return { refuel, launch, ticks };
    }

    it("keeps the user's changes and drops the timer's, with the state known around each", async () => {
      const { refuel, launch, ticks } = await fly();
      const fuelAt = (at: number) => seam.agent.call('get_state', { store: 'fleet', at });

      expect(await fuelAt(refuel.id - 1)).toEqual({ fuel: 95, launched: 0 });
      expect(await fuelAt(refuel.id)).toEqual({ fuel: 100, launched: 0 });
      expect(await fuelAt(launch.id - 1)).toEqual({ fuel: 70, launched: 0 });
      expect(await fuelAt(launch.id)).toEqual({ fuel: 70, launched: 1 });
      expect(await fuelAt(ticks[0]!.id - 1)).toEqual({ fuel: 58, launched: 1 });
      expect(await fuelAt(ticks[0]!.id)).toEqual({ fuel: 57, launched: 1 });
      expect(await seam.agent.call('get_state', { store: 'fleet' })).toEqual({ fuel: 40, launched: 1 });
      expect(await seam.agent.call('get_entry', { id: launch.id })).toMatchObject({
        diff: [{ op: 'replace', path: 'launched', before: 0, after: 1 }],
      });
    });

    it('shows in path_history where changes were dropped', async () => {
      const { refuel, launch, ticks } = await fly();

      const { items } = (await seam.agent.call('path_history', { store: 'fleet', path: 'fuel' })) as { items: Entry[] };

      expect(items.slice(0, 5)).toMatchObject([
        { id: refuel.id - 1, kind: 'log start', value: 95 },
        { id: refuel.id, kind: 'change', value: 100, cause: { chain: 'ship inspector > fleet.refuel' } },
        { id: launch.id - 1, kind: 'dropped changes', firstDropped: refuel.id + 1, dropped: 30, value: 70 },
        { id: ticks[0]!.id - 1, kind: 'dropped changes', firstDropped: launch.id + 1, dropped: 12, value: 58 },
        { id: ticks[0]!.id, kind: 'change', value: 57 },
      ]);
    });
  });

  it('gives the cause of the oldest change left, which made the value what the search asks for', async () => {
    await openApp(5);
    const fleet = TestBed.inject(FleetStore);
    fleet.applyTelemetry();
    fleet.applyTelemetry();
    fleet.launch();
    for (let time = 0; time < 10; time += 1) fleet.applyTelemetry();
    await expect.poll(() => seam.agent.call('get_state', { store: 'fleet' })).toEqual({ fuel: 88, launched: 1 });

    expect(await seam.agent.call('find_first', { store: 'fleet', path: 'launched', equals: 1 })).toMatchObject({
      found: 'change',
      cause: { chain: 'fleet.launch' },
    });
  });

  it('merges the dropped changes on both sides of a rare change dropped later', async () => {
    await openApp(12, 7);
    const fleet = TestBed.inject(FleetStore);
    const telemetry = () => {
      for (let time = 0; time < 12; time += 1) fleet.applyTelemetry();
    };
    fleet.launch();
    telemetry();
    fleet.refuel();
    telemetry();
    fleet.launch();
    telemetry();
    for (let time = 0; time < 20; time += 1) fleet.launch();
    await expect.poll(() => seam.agent.call('get_state', { store: 'fleet' })).toEqual({ fuel: 76, launched: 22 });

    const [refuel] = await seam.agent.entries([{ kind: 'change', cause: { chain: 'fleet.refuel' } }], { cause: 'refuel' });
    const { items } = (await seam.agent.call('path_history', { store: 'fleet', path: 'fuel' })) as { items: Entry[] };
    expect(items.slice(0, 3)).toMatchObject([
      { id: refuel!.id - 1, kind: 'log start', value: 88 },
      { id: refuel!.id, kind: 'change', value: 100 },
      { kind: 'dropped changes', firstDropped: refuel!.id + 1 },
    ]);
    const [, , gap, next] = items as [Entry, Entry, Entry, Entry];
    expect(gap['dropped']).toBe(gap.id - refuel!.id);
    expect(gap['dropped']).toBeGreaterThan(13);
    expect(next).toMatchObject({ id: gap.id + 1, kind: 'change', value: (gap['value'] as number) - 1 });
    expect(await seam.agent.call('get_state', { store: 'fleet', at: gap.id })).toEqual({ fuel: gap['value'], launched: 2 });
  });

  it('drops the busiest store\'s changes, even where another store has a more frequent cause', async () => {
    await openApp(20);
    const clock = TestBed.inject(ClockStore);
    for (let tick = 0; tick < 7; tick += 1) clock.tick();
    const fleet = TestBed.inject(FleetStore);
    for (let time = 0; time < 12; time += 1) causedBy(`telemetry ${time}`, () => fleet.applyTelemetry());

    await seam.agent.entries([
      { store: 'clock#1', kind: 'created' },
      ...Array.from({ length: 7 }, () => ({ store: 'clock#1', kind: 'change' })),
      ...Array.from({ length: 12 }, () => ({ store: 'fleet#1', kind: 'change' })),
    ]);
  });

  it("evicts only the entries of an event type dispatched in a loop", async () => {
    await openApp(20);
    const settings = TestBed.inject(SettingsStore);
    settings.open();
    const dispatcher = TestBed.inject(Dispatcher);
    for (let tick = 0; tick < 30; tick += 1) dispatcher.dispatch(ticked());

    await seam.agent.entries([
      { store: 'settings#1', kind: 'created' },
      { kind: 'event', event: '[Settings] opened' },
      ...Array.from({ length: 18 }, () => ({ kind: 'event', event: '[Clock] ticked' })),
    ]);
  });
});
