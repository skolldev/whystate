import { TestBed } from '@angular/core/testing';
import { inject } from '@angular/core';
import { patchState, signalStore, withLinkedState, withMethods, withState } from '@ngrx/signals';
import { withWhyState } from './public-api';
import { useSeamOne } from './testing/harness';

const FleetStore = signalStore(
  { providedIn: 'root' },
  withState({ ids: [] as string[] }),
  withMethods((store) => ({
    load(ids: string[]): void {
      patchState(store, { ids });
    },
  })),
  withWhyState('fleet'),
);

const PlannerStore = signalStore(
  { providedIn: 'root' },
  withState({ assignments: [] as string[] }),
  withLinkedState(() => {
    const fleet = inject(FleetStore);
    return { picked: () => fleet.ids()[0] ?? null };
  }),
  withMethods((store) => ({
    plan(assignment: string): void {
      patchState(store, { assignments: [...store.assignments(), assignment] });
    },
  })),
  withWhyState('planner'),
);

const ListStore = signalStore(
  { providedIn: 'root' },
  withState({ sortKey: 'name' }),
  withLinkedState(({ sortKey }) => ({ page: () => (sortKey(), 1) })),
  withMethods((store) => ({
    nextPage(): void {
      patchState(store, { page: store.page() + 1 });
    },
    sortBy(sortKey: string): void {
      patchState(store, { sortKey });
    },
  })),
  withWhyState('list'),
);

const withoutPatchState = {
  confidence: 'unknown',
  reason: 'state changed without a patchState, for example linked state following another store',
};

describe('linked state', () => {
  const seam = useSeamOne();

  it('records a change of linked state that follows another store on its own, as unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const planner = TestBed.inject(PlannerStore);
    const fleet = TestBed.inject(FleetStore);
    TestBed.tick();
    fleet.load(['ship-1']);
    TestBed.tick();

    const [, , , linked] = await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'planner#1' },
      { kind: 'change', store: 'fleet#1', paths: ['ids'], cause: { confidence: 'exact', chain: 'fleet.load' } },
      { kind: 'change', store: 'planner#1', paths: ['picked'], cause: { confidence: 'unknown' } },
    ]);
    expect(await seam.agent.call('get_state', { store: 'planner#1', at: linked!.id })).toEqual({
      assignments: [],
      picked: 'ship-1',
    });
    expect(await seam.agent.call('get_state', { store: 'planner#1' })).toEqual({ assignments: [], picked: 'ship-1' });
    expect(linked!.cause).toEqual(withoutPatchState);
    const inFull = await seam.agent.call('get_entry', { id: linked!.id });
    expect(inFull).toMatchObject({ cause: withoutPatchState });
    expect(inFull).not.toHaveProperty('stack');

    planner.plan('c-1');
    TestBed.tick();

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'created', store: 'planner#1' },
      { kind: 'change', store: 'fleet#1', paths: ['ids'] },
      { kind: 'change', store: 'planner#1', paths: ['picked'], cause: { confidence: 'unknown' } },
      { kind: 'change', store: 'planner#1', paths: ['assignments'], cause: { confidence: 'exact', chain: 'planner.plan' } },
    ]);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('changed outside any of its methods'))).toEqual([]);
  });

  it("records linked state that follows the store's own state in the change of the method that reset it", async () => {
    const list = TestBed.inject(ListStore);
    TestBed.tick();
    list.nextPage();
    TestBed.tick();
    list.sortBy('date');
    TestBed.tick();

    await seam.agent.entries([
      { kind: 'created', store: 'list#1' },
      { kind: 'change', store: 'list#1', paths: ['page'], cause: { confidence: 'exact', chain: 'list.nextPage' } },
      { kind: 'change', store: 'list#1', paths: ['sortKey', 'page'], cause: { confidence: 'exact', chain: 'list.sortBy' } },
    ]);
  });

  it('records nothing more for a store whose changes all come from its methods', async () => {
    const fleet = TestBed.inject(FleetStore);
    TestBed.tick();
    fleet.load(['ship-1']);
    TestBed.tick();
    fleet.load(['ship-1', 'ship-2']);
    TestBed.tick();

    await seam.agent.entries([
      { kind: 'created', store: 'fleet#1' },
      { kind: 'change', store: 'fleet#1', paths: ['ids'], cause: { confidence: 'exact', chain: 'fleet.load' } },
      { kind: 'change', store: 'fleet#1', paths: ['ids[1]'], cause: { confidence: 'exact', chain: 'fleet.load' } },
    ]);
  });
});
