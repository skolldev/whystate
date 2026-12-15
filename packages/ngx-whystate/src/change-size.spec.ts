import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { withWhyState } from './public-api';
import { ids, useSeamOne } from './testing/harness';

const HistoryStore = signalStore(
  { providedIn: 'root' },
  withState({ samples: [] as number[], byId: {} as Record<string, string> }),
  withMethods((store) => ({
    push(...values: number[]): void {
      patchState(store, (state) => ({ samples: [...state.samples, ...values] }));
    },
    unshift(...values: number[]): void {
      patchState(store, (state) => ({ samples: [...values, ...state.samples] }));
    },
    /** A sliding window: drops the oldest samples and appends new ones. */
    slide(drop: number, ...values: number[]): void {
      patchState(store, (state) => ({ samples: [...state.samples.slice(drop), ...values] }));
    },
    /** Prepends and keeps the newest `keep`, as a newest-first list with a cap does. */
    unshiftCapped(keep: number, ...values: number[]): void {
      patchState(store, (state) => ({ samples: [...values, ...state.samples].slice(0, keep) }));
    },
    set(index: number, value: number): void {
      patchState(store, (state) => ({ samples: state.samples.map((sample, at) => (at === index ? value : sample)) }));
    },
    put(id: string, value: string): void {
      patchState(store, (state) => ({ byId: { ...state.byId, [id]: value } }));
    },
    drop(id: string): void {
      patchState(store, (state) => ({ byId: Object.fromEntries(Object.entries(state.byId).filter(([key]) => key !== id)) }));
    },
  })),
  withWhyState('history'),
);

describe('change size', () => {
  const seam = useSeamOne();

  it("starts a change's stack trace at the store method, not at whystate's or NgRx's frames", async () => {
    TestBed.inject(HistoryStore).push(1);

    const [, change] = await seam.agent.entries([{ kind: 'created' }, { kind: 'change', paths: ['samples'] }]);

    const { stack } = (await seam.agent.call('get_entry', { id: change!.id })) as { stack: string };
    const [first] = stack.split('\n');
    expect(first).toMatch(/push .*change-size\.spec\.ts/);
    expect(stack).not.toMatch(/captureStack|executeWatcher|notifyWatchers|patchState|@ngrx/);
    // Below the method, the app's frames that called it, the test's own line, without whystate's wrapper between them.
    expect(stack.split('\n').slice(1).join('\n')).toContain('change-size.spec.ts');
    expect(stack).not.toMatch(/ngx-whystate[\\/]src[\\/]lib[\\/]/);
  });

  it('diffs an array by element when elements were appended, prepended, or shifted off its start and pushed', async () => {
    const history = TestBed.inject(HistoryStore);
    history.push(1, 2, 3);
    history.push(4);
    history.unshift(-1, 0);
    history.slide(2, 5, 6);
    history.slide(1);
    history.unshiftCapped(4, 9);
    history.set(1, 7);

    const [, first, pushed, unshifted, slid, shifted, capped, edited] = await seam.agent.entries([
      { kind: 'created' },
      // From empty nothing is kept, so the array is replaced whole.
      { kind: 'change', paths: ['samples'] },
      { kind: 'change', paths: ['samples[3]'] },
      { kind: 'change', paths: ['samples[0]', 'samples[1]'] },
      // [-1, 0, 1, 2, 3, 4] → [1, 2, 3, 4, 5, 6]: removes from the end of the start first, so each index is the one before the change.
      { kind: 'change', paths: ['samples[1]', 'samples[0]', 'samples[4]', 'samples[5]'] },
      { kind: 'change', paths: ['samples[0]'] },
      // [2, 3, 4, 5, 6] → [9, 2, 3, 4]
      { kind: 'change', paths: ['samples[4]', 'samples[3]', 'samples[0]'] },
      // A change in the middle replaces the array whole.
      { kind: 'change', paths: ['samples'] },
    ]);

    const at = (entry: { id: number } | undefined) => seam.agent.call('get_state', { store: 'history', path: 'samples', at: entry!.id });
    expect(await at(first)).toEqual([1, 2, 3]);
    expect(await at(pushed)).toEqual([1, 2, 3, 4]);
    expect(await at(unshifted)).toEqual([-1, 0, 1, 2, 3, 4]);
    expect(await at(slid)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await at(shifted)).toEqual([2, 3, 4, 5, 6]);
    expect(await at(capped)).toEqual([9, 2, 3, 4]);
    expect(await at(edited)).toEqual([9, 7, 3, 4]);

    expect(await seam.agent.call('get_entry', { id: slid!.id })).toMatchObject({
      diff: [
        { op: 'remove', path: 'samples[1]', before: 0 },
        { op: 'remove', path: 'samples[0]', before: -1 },
        { op: 'add', path: 'samples[4]', after: 5 },
        { op: 'add', path: 'samples[5]', after: 6 },
      ],
    });
  });

  it('replaces an array whole when it kept fewer elements than were removed or added', async () => {
    const history = TestBed.inject(HistoryStore);
    history.push(1, 2, 3, 4);
    history.slide(3, 5);
    history.push(6, 7, 8);

    await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['samples'] },
      { kind: 'change', paths: ['samples'] },
      { kind: 'change', paths: ['samples'] },
    ]);
    expect(await seam.agent.call('get_state', { store: 'history', path: 'samples' })).toEqual([4, 5, 6, 7, 8]);
  });

  it('moves no other key when a key that looks like an index is removed from an object', async () => {
    const history = TestBed.inject(HistoryStore);
    history.put('3', 'three');
    history.put('7', 'seven');
    history.drop('3');

    const [, three, seven] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['byId[3]'] },
      { kind: 'change', paths: ['byId[7]'] },
      { kind: 'change', paths: ['byId[3]'] },
    ]);
    expect(ids(await seam.agent.call('list_entries', { path: 'byId.7' }))).toEqual(ids([seven]));
    expect(three).toBeDefined();
  });

  it('answers path_history and find_first on an array and on an element across element-wise changes', async () => {
    const history = TestBed.inject(HistoryStore);
    history.push(1, 2, 3);
    history.push(4);
    history.slide(1, 5);
    history.unshift(0);

    const [created, first, pushed, slid, unshifted] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['samples'] },
      { kind: 'change', paths: ['samples[3]'] },
      { kind: 'change', paths: ['samples[0]', 'samples[3]'] },
      { kind: 'change', paths: ['samples[0]'] },
    ]);

    const values = async (path: string) =>
      ((await seam.agent.call('path_history', { store: 'history', path })) as { items: { id: number; value?: unknown }[] }).items.map(({ id, value }) => ({
        id,
        value,
      }));
    expect(await values('samples')).toEqual([
      { id: created!.id, value: [] },
      { id: first!.id, value: [1, 2, 3] },
      { id: pushed!.id, value: [1, 2, 3, 4] },
      { id: slid!.id, value: [2, 3, 4, 5] },
      { id: unshifted!.id, value: [0, 2, 3, 4, 5] },
    ]);
    // The append doesn't touch samples[1]; the shift and the prepend move another element there.
    expect(await values('samples[1]')).toEqual([
      { id: created!.id, value: undefined },
      { id: first!.id, value: 2 },
      { id: slid!.id, value: 3 },
      { id: unshifted!.id, value: 2 },
    ]);
    expect(ids(await seam.agent.call('list_entries', { path: 'samples[1]' }))).toEqual(ids([first, slid, unshifted]));
    expect(ids(await seam.agent.call('list_entries', { path: 'samples[3]' }))).toEqual(ids([first, pushed, slid, unshifted]));

    expect(
      await seam.agent.call('find_first', { store: 'history', path: 'samples[1]', equals: 3 }),
    ).toMatchObject({ found: 'change', id: slid!.id });
    expect(
      await seam.agent.call('find_first', { store: 'history', path: 'samples[4]', equals: 5 }),
    ).toMatchObject({ found: 'change', id: unshifted!.id });
  });
});
