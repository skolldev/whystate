import { TestBed } from '@angular/core/testing';
import { inject } from '@angular/core';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { Dispatcher, event, Events, on, withEventHandlers, withReducer } from '@ngrx/signals/events';
import { rxMethod } from '@ngrx/signals/rxjs-interop';
import { map, observeOn, queueScheduler, switchMap, tap, timer } from 'rxjs';
import { withWhyState } from './public-api';
import { useSeamOne, type Entry } from './testing/harness';

const planCommitted = event('[Contracts] planCommitted');
const draftCleared = event('[Planner] draftCleared');

/** A store whose `rxMethod` dispatches `[Contracts] planCommitted` once the backend (a timer) confirms. */
const ContractsStore = signalStore(
  { providedIn: 'root' },
  withState({ plan: '' }),
  withMethods((store, dispatcher = inject(Dispatcher)) => ({
    commitPlan: rxMethod<string>(switchMap(() => timer(0).pipe(tap(() => dispatcher.dispatch(planCommitted()))))),
    // Dispatches from work running on queueScheduler, so NgRx delivers the event to `Events` after the dispatch returns.
    commitQueued: rxMethod<string>(
      switchMap(() => timer(0).pipe(observeOn(queueScheduler), tap(() => dispatcher.dispatch(planCommitted())))),
    ),
  })),
  withWhyState('contracts'),
);

/** A store that reduces `[Contracts] planCommitted`, and has an `rxMethod` that stays in flight for a while. */
const FleetStore = signalStore(
  { providedIn: 'root' },
  withState({ launched: 0, fuel: 0 }),
  withReducer(on(planCommitted, (_, state) => ({ launched: state.launched + 6 }))),
  withMethods(() => ({
    refuel: rxMethod<number>(switchMap(() => timer(50))),
  })),
  withWhyState('fleet'),
);

/**
 * A store whose handler emits `[Planner] draftCleared` on `[Contracts] planCommitted`,
 * and whose handler of that event clears the draft: it is delivered after
 * `[Contracts] planCommitted`'s delivery returns, being dispatched during it.
 */
const PlannerStore = signalStore(
  { providedIn: 'root' },
  withState({ draft: 'route a' }),
  withEventHandlers((store, events = inject(Events)) => ({
    clear$: events.on(planCommitted).pipe(map(() => draftCleared())),
    cleared$: events.on(draftCleared).pipe(tap(() => patchState(store, { draft: '' }))),
  })),
  withWhyState('planner'),
);

describe('event origins', () => {
  const seam = useSeamOne();

  it('gives an event dispatched from an async callback the one call in flight as its likely origin', async () => {
    TestBed.inject(FleetStore);
    TestBed.inject(ContractsStore).commitPlan('p-1');

    const [, , dispatched, launched] = await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'contracts#1' },
      { kind: 'event', event: '[Contracts] planCommitted', origin: { confidence: 'likely', chain: 'contracts.commitPlan' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'likely', chain: 'contracts.commitPlan > [Contracts] planCommitted' } },
    ]);

    expect(await seam.agent.call('get_entry', { id: dispatched!.id })).toMatchObject({
      origin: { confidence: 'likely', chain: 'contracts.commitPlan', calls: [{ store: 'contracts#1', method: 'commitPlan', args: ['p-1'] }] },
    });
    expect(((await seam.agent.call('list_entries', { cause: 'commitPlan' })) as { entries: Entry[] }).entries).toMatchObject([
      { id: launched!.id, kind: 'change' },
    ]);
  });

  it('gives the handlers of an event with an origin, and the events they emit, that origin', async () => {
    TestBed.inject(PlannerStore);
    TestBed.inject(ContractsStore).commitPlan('p-3');

    await seam.agent.entries([
      { kind: 'created', store: 'planner#1' },
      { kind: 'created', store: 'contracts#1' },
      { kind: 'event', event: '[Contracts] planCommitted', origin: { confidence: 'likely', chain: 'contracts.commitPlan' } },
      { kind: 'event', event: '[Planner] draftCleared' },
      {
        kind: 'change',
        store: 'planner#1',
        cause: { confidence: 'likely', chain: 'contracts.commitPlan > [Contracts] planCommitted > [Planner] draftCleared' },
      },
    ]);
  });

  it('gives the handlers of an event with an origin that origin, also when its delivery waits until the dispatch returns', async () => {
    TestBed.inject(PlannerStore);
    TestBed.inject(ContractsStore).commitQueued('p-4');

    await seam.agent.entries([
      { kind: 'created', store: 'planner#1' },
      { kind: 'created', store: 'contracts#1' },
      { kind: 'event', event: '[Contracts] planCommitted', origin: { confidence: 'likely', chain: 'contracts.commitQueued' } },
      { kind: 'event', event: '[Planner] draftCleared' },
      {
        kind: 'change',
        store: 'planner#1',
        cause: { confidence: 'likely', chain: 'contracts.commitQueued > [Contracts] planCommitted > [Planner] draftCleared' },
      },
    ]);
  });

  it('gives an event dispatched while calls of several stores are in flight an ambiguous origin, with each candidate', async () => {
    TestBed.inject(FleetStore).refuel(100);
    TestBed.inject(ContractsStore).commitPlan('p-2');

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'contracts#1' },
      { kind: 'event', event: '[Contracts] planCommitted', origin: { confidence: 'ambiguous', chains: ['fleet.refuel', 'contracts.commitPlan'] } },
      {
        kind: 'change',
        store: 'fleet#1',
        cause: {
          confidence: 'ambiguous',
          chains: ['fleet.refuel > [Contracts] planCommitted', 'contracts.commitPlan > [Contracts] planCommitted'],
        },
      },
    ]);
  });

  it('gives an event dispatched with nothing in flight no origin, and its reducers an exact cause', async () => {
    TestBed.inject(FleetStore);
    TestBed.inject(Dispatcher).dispatch(planCommitted());

    const [, dispatched] = await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'event', event: '[Contracts] planCommitted' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: '[Contracts] planCommitted' } },
    ]);

    expect(dispatched).not.toHaveProperty('origin');
    expect(await seam.agent.call('get_entry', { id: dispatched!.id })).not.toHaveProperty('origin');
  });
});
