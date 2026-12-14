import { TestBed } from '@angular/core/testing';
import { inject } from '@angular/core';
import { patchState, signalStore, type, withMethods, withState } from '@ngrx/signals';
import { Dispatcher, event, on, withReducer } from '@ngrx/signals/events';
import { causedBy, withWhyState } from './public-api';
import { ids, useSeamOne } from './testing/harness';

const reset = event('[Fleet] reset', type<{ speed: number }>());

// Unprotected, so a test can write to it from outside, as a sampler would.
const FleetStore = signalStore(
  { providedIn: 'root', protectedState: false },
  withState({ speed: 0, heading: 0 }),
  withReducer(on(reset, ({ payload }) => ({ speed: payload.speed }))),
  withMethods((store, dispatcher = inject(Dispatcher)) => ({
    applyTelemetry(speed: number): void {
      patchState(store, { speed });
    },
    steer(heading: number): void {
      causedBy('autopilot', () => patchState(store, { heading }));
    },
    resetAll(): void {
      dispatcher.dispatch(reset({ speed: 0 }));
    },
  })),
  withWhyState('fleet'),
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
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > applyTelemetry' } },
    ]);
    expect(await seam.agent.call('get_change', { id: applied!.id })).toMatchObject({
      cause: {
        confidence: 'exact',
        chain: 'sampler > applyTelemetry',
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
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'steer > autopilot' } },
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
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > resetAll > [Fleet] reset' } },
    ]);
  });

  it('lets list_changes find the changes it labels by its label', async () => {
    const fleet = TestBed.inject(FleetStore);
    causedBy('sampler', () => fleet.applyTelemetry(4));
    fleet.applyTelemetry(5);
    fleet.steer(180);

    const [, labelled, , steered] = await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'sampler > applyTelemetry' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'applyTelemetry' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'steer > autopilot' } },
    ]);
    expect(ids(await seam.agent.call('list_changes', { method: 'sampler' }))).toEqual(ids([labelled]));
    expect(ids(await seam.agent.call('list_changes', { method: 'autopilot' }))).toEqual(ids([steered]));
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
});
