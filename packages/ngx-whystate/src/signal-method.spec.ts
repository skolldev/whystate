import { Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalMethod, signalStore, withMethods, withState } from '@ngrx/signals';
import { withWhyState } from './public-api';
import { useSeamOne } from './testing/harness';

/** A store whose only method is a `signalMethod`. */
const CounterStore = signalStore(
  { providedIn: 'root' },
  withState({ count: 0 }),
  withMethods((store) => ({
    setCount: signalMethod<number>((count) => patchState(store, { count })),
  })),
  withWhyState('counter'),
);

// The README's "When the cause is unknown" relies on these: NgRx runs a
// signalMethod's function within the call for a plain value, but from an
// effect, later, for a signal.
describe('signalMethod', () => {
  const seam = useSeamOne();

  it('records a call with a plain value as the exact cause of its change', async () => {
    TestBed.inject(CounterStore).setCount(3);

    await seam.agent.entries([
      { kind: 'created', store: 'counter#1' },
      { kind: 'change', store: 'counter#1', paths: ['count'], cause: { confidence: 'exact', chain: 'counter.setCount' } },
    ]);
  });

  it('records the change after a bound signal is set as unknown', async () => {
    const counter = TestBed.inject(CounterStore);
    const count = signal(0);
    counter.setCount(count, { injector: TestBed.inject(Injector) });
    TestBed.tick();
    count.set(3);
    TestBed.tick();

    await seam.agent.entries([
      { kind: 'created', store: 'counter#1' },
      { kind: 'change', store: 'counter#1', paths: ['count'], cause: { confidence: 'unknown' } },
    ]);
  });
});
