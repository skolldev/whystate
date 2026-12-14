import { TestBed } from '@angular/core/testing';
import { inject } from '@angular/core';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { withWhyState } from './public-api';
import { ids, useSeamOne } from './testing/harness';

// Three stores with a method of the same name: a chain tells them apart only by store name.
const FleetStore = signalStore(
  { providedIn: 'root' },
  withState({ launched: 0 }),
  withMethods((store) => ({
    launch(): void {
      patchState(store, (state) => ({ launched: state.launched + 1 }));
    },
  })),
  withWhyState('fleet'),
);

const ShipInspectorStore = signalStore(
  { providedIn: 'root' },
  withState({ inspected: false }),
  withMethods((store, fleet = inject(FleetStore)) => ({
    launch(): void {
      patchState(store, { inspected: true });
      fleet.launch();
    },
  })),
  withWhyState('shipInspector'),
);

const TugStore = signalStore(
  { providedIn: 'root' },
  withState({ launched: false }),
  withMethods((store) => ({
    launch(): void {
      patchState(store, { launched: true });
    },
  })),
  withWhyState('tug'),
);

describe('qualified chains', () => {
  const seam = useSeamOne();

  it("names each method call in a chain with its store's name, not its instance id", async () => {
    TestBed.inject(ShipInspectorStore).launch();

    const [, , , launched] = await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'shipInspector#1' },
      { kind: 'change', store: 'shipInspector#1', cause: { confidence: 'exact', chain: 'shipInspector.launch' } },
      { kind: 'change', store: 'fleet#1', cause: { confidence: 'exact', chain: 'shipInspector.launch > fleet.launch' } },
    ]);
    expect(await seam.agent.call('get_change', { id: launched!.id })).toMatchObject({
      cause: {
        chain: 'shipInspector.launch > fleet.launch',
        calls: [
          { store: 'shipInspector#1', method: 'launch', args: [] },
          { store: 'fleet#1', method: 'launch', args: [] },
        ],
      },
    });
  });

  it("filters by a method qualified with its store's name, anywhere in the chain", async () => {
    TestBed.inject(ShipInspectorStore).launch();
    TestBed.inject(TugStore).launch();

    const [, , inspected, launched, , tugged] = await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'shipInspector#1' },
      { kind: 'change', store: 'shipInspector#1', cause: { chain: 'shipInspector.launch' } },
      { kind: 'change', store: 'fleet#1', cause: { chain: 'shipInspector.launch > fleet.launch' } },
      { kind: 'created', store: 'tug#1' },
      { kind: 'change', store: 'tug#1', cause: { chain: 'tug.launch' } },
    ]);

    expect(ids(await seam.agent.call('list_changes', { method: 'fleet.launch' }))).toEqual(ids([launched]));
    expect(ids(await seam.agent.call('list_changes', { method: 'shipInspector.launch' }))).toEqual(ids([inspected, launched]));
    expect(ids(await seam.agent.call('list_changes', { method: 'tug.launch' }))).toEqual(ids([tugged]));
    // A bare method name still matches that method on any store.
    expect(ids(await seam.agent.call('list_changes', { method: 'launch' }))).toEqual(ids([inspected, launched, tugged]));
  });
});
