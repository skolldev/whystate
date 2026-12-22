import { TestBed } from '@angular/core/testing';
import { inject } from '@angular/core';
import { patchState, signalStore, type, withMethods, withState } from '@ngrx/signals';
import { Dispatcher, event, on, withReducer } from '@ngrx/signals/events';
import { rxMethod } from '@ngrx/signals/rxjs-interop';
import { map, switchMap, tap, timer } from 'rxjs';
import { causedBy, withWhyState } from './public-api';
import { ids, useSeamOne } from './testing/harness';

const reset = event('[Fleet] reset', type<{ speed: number }>());

const FleetStore = signalStore(
  { providedIn: 'root', protectedState: false },
  withState({ speed: 0, heading: 0 }),
  withReducer(on(reset, ({ payload }) => ({ speed: payload.speed }))),
  withMethods((store, dispatcher = inject(Dispatcher)) => ({
    applyTelemetry(speed: number): void {
      patchState(store, { speed });
    },
    steer(heading: number): void {
      causedBy('sampler', () => patchState(store, { heading }));
    },
    resetAll(): void {
      dispatcher.dispatch(reset({ speed: 0 }));
    },
  })),
  withWhyState('fleet'),
);

const TankStore = signalStore(
  { providedIn: 'root', protectedState: false },
  withState({ fuel: 0 }),
  withMethods((store, dispatcher = inject(Dispatcher)) => ({
    fill(fuel: number): void {
      patchState(store, { fuel });
    },
    refuel: rxMethod<number>(
      switchMap((fuel) => timer(0).pipe(map(() => fuel), tap(() => causedBy('Api', () => patchState(store, { fuel }))))),
    ),
    drain: rxMethod<void>(switchMap(() => timer(0).pipe(tap(() => causedBy('Api', () => dispatcher.dispatch(reset({ speed: 9 }))))))),
    wait: rxMethod<void>(switchMap(() => timer(60_000))),
    hold: rxMethod<void>(switchMap(() => timer(60_000))),
  })),
  withWhyState('tank'),
);

describe('causedBy', () => {
  const seam = useSeamOne();

  it('puts its label before a store method called inside it, as an exact cause', async () => {
    const fleet = TestBed.inject(FleetStore);
    const result = causedBy('sampler', () => {
      fleet.applyTelemetry(12);
      return 'sampled';
    });
    expect(result).toBe('sampled');

    const [, applied] = await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > fleet.applyTelemetry' } },
    ]);
    expect(await seam.agent.call('get_entry', { id: applied!.id })).toMatchObject({
      cause: {
        confidence: 'exact',
        chain: 'sampler > fleet.applyTelemetry',
        calls: [{ label: 'sampler' }, { store: 'fleet#1', method: 'applyTelemetry', args: [12] }],
      },
    });
  });

  it('is the exact cause of a patchState made directly inside it', async () => {
    const fleet = TestBed.inject(FleetStore);
    causedBy('sampler', () => patchState(fleet, { speed: 3 }));

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler' } },
    ]);
  });

  it('comes after the method it is called in, in call order', async () => {
    TestBed.inject(FleetStore).steer(90);

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'fleet.steer > sampler' } },
    ]);
  });

  it('is in the chain of an event dispatched inside it, for that event\'s reducers', async () => {
    const fleet = TestBed.inject(FleetStore);
    causedBy('sampler', () => TestBed.inject(Dispatcher).dispatch(reset({ speed: 1 })));
    causedBy('sampler', () => fleet.resetAll());

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'event', event: '[Fleet] reset' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > [Fleet] reset' } },
      { kind: 'event', event: '[Fleet] reset' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > fleet.resetAll > [Fleet] reset' } },
    ]);
  });

  it('lets list_entries find the changes it labels by its label', async () => {
    const fleet = TestBed.inject(FleetStore);
    causedBy('sampler', () => fleet.applyTelemetry(4));
    fleet.applyTelemetry(5);
    fleet.steer(180);

    const [, labelled, , steered] = await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > fleet.applyTelemetry' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'fleet.applyTelemetry' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'fleet.steer > sampler' } },
    ]);
    expect(ids(await seam.agent.call('list_entries', { cause: 'sampler' }))).toEqual(ids([labelled, steered]));
  });

  it('does not label a change made after an await inside it', async () => {
    const fleet = TestBed.inject(FleetStore);
    await causedBy('sampler', async () => {
      await Promise.resolve();
      patchState(fleet, { speed: 7 });
    });

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'unknown' } },
    ]);
  });

  it('comes after the call in flight whose async work it is called in, and keeps that cause likely', async () => {
    TestBed.inject(TankStore).refuel(80);

    const [, refuelled] = await seam.agent.entries([
      { kind: 'created', store: 'tank#1' },
      { kind: 'change', store: 'tank#1', cause: { confidence: 'likely', chain: 'tank.refuel > Api' } },
    ]);
    expect(ids(await seam.agent.call('list_entries', { cause: 'tank.refuel' }))).toEqual(ids([refuelled]));
  });

  it('comes after each candidate when several calls of the store are in flight', async () => {
    const tank = TestBed.inject(TankStore);
    tank.wait();
    tank.hold();
    causedBy('gauge', () => causedBy('sampler', () => patchState(tank, { fuel: 5 })));

    await seam.agent.entries([
      { kind: 'created', store: 'tank#1' },
      {
        kind: 'change',
        store: 'tank#1',
        cause: { confidence: 'ambiguous', chains: ['tank.wait > gauge > sampler', 'tank.hold > gauge > sampler'] },
      },
    ]);
  });

  it('gives an event dispatched inside it the calls in flight on any store as its origin, before the label', async () => {
    TestBed.inject(FleetStore);
    TestBed.inject(TankStore).drain();

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'tank#1' },
      { kind: 'event', event: '[Fleet] reset', origin: { confidence: 'likely', chain: 'tank.drain > Api' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'likely', chain: 'tank.drain > Api > [Fleet] reset' } },
    ]);
  });

  it('stays exact for a method called inside it, and for a store with nothing in flight, while another store has a call in flight', async () => {
    const fleet = TestBed.inject(FleetStore);
    TestBed.inject(TankStore).wait();
    causedBy('sampler', () => fleet.applyTelemetry(6));
    causedBy('sampler', () => patchState(fleet, { speed: 7 }));

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'tank#1' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > fleet.applyTelemetry' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler' } },
    ]);
  });

  it('stays exact for a method called inside it while a call of the same store is in flight', async () => {
    const tank = TestBed.inject(TankStore);
    tank.wait();
    causedBy('sampler', () => tank.fill(40));

    await seam.agent.entries([
      { kind: 'created', store: 'tank#1' },
      { kind: 'change', store: 'tank#1', cause: { confidence: 'exact', chain: 'sampler > tank.fill' } },
    ]);
  });

  it('does not come after an async call started inside it', async () => {
    const tank = TestBed.inject(TankStore);
    TestBed.inject(FleetStore);
    causedBy('sampler', () => {
      tank.wait();
      patchState(tank, { fuel: 8 });
      TestBed.inject(Dispatcher).dispatch(reset({ speed: 2 }));
    });

    const [, , , dispatched] = await seam.agent.entries([
      { kind: 'created', store: 'tank#1' },
      { kind: 'created', store: 'fleet#1' },
      { kind: 'change', store: 'tank#1', cause: { confidence: 'exact', chain: 'sampler' } },
      { kind: 'event', event: '[Fleet] reset' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > [Fleet] reset' } },
    ]);
    expect(dispatched).not.toHaveProperty('origin');
  });

  it('still comes after a call that a new call made inside it cancels', async () => {
    TestBed.inject(FleetStore);
    const tank = TestBed.inject(TankStore);
    tank.wait();
    causedBy('Api', () => {
      tank.wait();
      patchState(tank, { fuel: 3 });
      TestBed.inject(Dispatcher).dispatch(reset({ speed: 4 }));
    });

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'tank#1' },
      { kind: 'change', store: 'tank#1', cause: { confidence: 'likely', chain: 'tank.wait > Api' } },
      { kind: 'event', event: '[Fleet] reset', origin: { confidence: 'likely', chain: 'tank.wait > Api' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'likely', chain: 'tank.wait > Api > [Fleet] reset' } },
    ]);
  });
});
