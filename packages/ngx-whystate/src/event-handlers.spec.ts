import { TestBed } from '@angular/core/testing';
import { Injectable, inject } from '@angular/core';
import { patchState, signalStore, type, withState } from '@ngrx/signals';
import { Dispatcher, event, Events, on, withEventHandlers, withReducer } from '@ngrx/signals/events';
import { delay, map, tap } from 'rxjs';
import { withWhyState } from './public-api';
import { useSeamOne } from './testing/harness';

const ticked = event('[Clock] ticked');
const arrived = event('[Fleet] arrived', type<{ contractId: string }>());
const delivered = event('[Contracts] delivered', type<{ contractId: string }>());
const closed = event('[Clock] closed');
const audited = event('[Contracts] audited');

/** A plain service that reacts to one event by dispatching another, as an app's services do. */
@Injectable({ providedIn: 'root' })
class Fleet {
  constructor() {
    const dispatcher = inject(Dispatcher);
    inject(Events)
      .on(ticked)
      .subscribe(() => dispatcher.dispatch(arrived({ contractId: 'c-1' })));
  }
}

/** A plain service that dispatches `[Contracts] audited` while `[Clock] closed` is delivered. */
@Injectable({ providedIn: 'root' })
class Auditor {
  constructor() {
    const dispatcher = inject(Dispatcher);
    inject(Events)
      .on(closed)
      .subscribe(() => dispatcher.dispatch(audited()));
  }
}

/** A store whose handler for `[Fleet] arrived` changes its state and emits `[Contracts] delivered`; its `[Contracts] audited` handler writes later. */
const ContractsStore = signalStore(
  { providedIn: 'root' },
  withState({ delivered: [] as string[], audited: false }),
  withEventHandlers((store, events = inject(Events)) => ({
    deliver$: events.on(arrived).pipe(
      tap(({ payload }) => patchState(store, { delivered: [...store.delivered(), payload.contractId] })),
      map(({ payload }) => delivered(payload)),
    ),
    audit$: events.on(audited).pipe(
      delay(0),
      tap(() => patchState(store, { audited: true })),
    ),
  })),
  withWhyState('contracts'),
);

const LedgerStore = signalStore(
  { providedIn: 'root' },
  withState({ paid: [] as string[] }),
  withReducer(on(delivered, ({ payload }, state) => ({ paid: [...state.paid, payload.contractId] }))),
  withWhyState('ledger'),
);

describe('event handlers', () => {
  const seam = useSeamOne();

  it('gives a handler of an event dispatched during another event its own event in the chain, and the events it emits too', async () => {
    TestBed.inject(LedgerStore);
    TestBed.inject(ContractsStore);
    TestBed.inject(Fleet);
    TestBed.inject(Dispatcher).dispatch(ticked());

    await seam.agent.entries([
      { kind: 'created', store: 'ledger#1' },
      { kind: 'created', store: 'contracts#1' },
      { kind: 'event', event: '[Clock] ticked' },
      { kind: 'event', event: '[Fleet] arrived' },
      { kind: 'change', store: 'contracts#1', cause: { confidence: 'exact', chain: '[Clock] ticked > [Fleet] arrived' } },
      { kind: 'event', event: '[Contracts] delivered' },
      {
        kind: 'change',
        store: 'ledger#1',
        cause: { confidence: 'exact', chain: '[Clock] ticked > [Fleet] arrived > [Contracts] delivered' },
      },
    ]);
  });

  it('gives a handler of an event dispatched at the top level that event as its exact cause', async () => {
    TestBed.inject(ContractsStore);
    TestBed.inject(Dispatcher).dispatch(arrived({ contractId: 'c-2' }));

    await seam.agent.entries([
      { kind: 'created', store: 'contracts#1' },
      { kind: 'event', event: '[Fleet] arrived' },
      { kind: 'change', store: 'contracts#1', cause: { confidence: 'exact', chain: '[Fleet] arrived' } },
      { kind: 'event', event: '[Contracts] delivered' },
    ]);
  });

  it('leaves no chain behind for a handler that writes after its event was delivered', async () => {
    TestBed.inject(ContractsStore);
    TestBed.inject(Auditor);
    // Dispatched during another event's delivery, where a chain left behind would outlive the dispatch.
    TestBed.inject(Dispatcher).dispatch(closed());

    await seam.agent.entries([
      { kind: 'created', store: 'contracts#1' },
      { kind: 'event', event: '[Clock] closed' },
      { kind: 'event', event: '[Contracts] audited' },
      { kind: 'change', store: 'contracts#1', cause: { confidence: 'unknown' } },
    ]);
  });
});
