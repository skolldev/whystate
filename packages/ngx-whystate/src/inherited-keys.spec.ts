import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { withWhyState } from './public-api';
import { useSeamOne } from './testing/harness';

/** Keys an object inherits from `Object.prototype` are plain keys in a store's state. */
const ApiStore = signalStore(
  { providedIn: 'root' },
  withState({ response: {} as Record<string, unknown>, labels: {} as Record<string, string> }),
  withMethods((store) => ({
    /** Like a server response: `JSON.parse` makes `__proto__` an own key. */
    receive(body: string): void {
      patchState(store, { response: JSON.parse(body) as Record<string, unknown> });
    },
    label(key: string, text: string): void {
      patchState(store, (state) => ({ labels: { ...state.labels, [key]: text } }));
    },
    unlabel(key: string): void {
      patchState(store, (state) => ({ labels: Object.fromEntries(Object.entries(state.labels).filter(([k]) => k !== key)) }));
    },
  })),
  withWhyState('api'),
);

describe('keys named like Object.prototype members', () => {
  const seam = useSeamOne();

  it('records a value inside an own __proto__ key, and writes to no prototype', async () => {
    const api = TestBed.inject(ApiStore);
    api.receive('{"__proto__": {"x": 1}}');
    api.receive('{"__proto__": {"x": 2}}');

    const [, received, changed] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['response.__proto__'] },
      { kind: 'change', paths: ['response.__proto__.x'] },
    ]);

    // Compared as JSON text: an object literal's `__proto__` would set its prototype.
    const response = async (at: number) => JSON.stringify(await seam.agent.call('get_state', { store: 'api', at, path: 'response' }));
    expect(await response(received!.id)).toBe('{"__proto__":{"x":1}}');
    expect(await response(changed!.id)).toBe('{"__proto__":{"x":2}}');
    expect(JSON.stringify(await seam.agent.call('get_state', { store: 'api', path: 'response' }))).toBe('{"__proto__":{"x":2}}');
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });

  it('records adding and removing a key named toString', async () => {
    const api = TestBed.inject(ApiStore);
    api.label('toString', 'shown');
    api.unlabel('toString');

    const [created, added, removed] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', paths: ['labels.toString'] },
      { kind: 'change', paths: ['labels.toString'] },
    ]);

    expect(await seam.agent.call('get_change', { id: added!.id })).toMatchObject({
      diff: [{ op: 'add', path: 'labels.toString', after: 'shown' }],
    });
    expect(await seam.agent.call('get_change', { id: removed!.id })).toMatchObject({
      diff: [{ op: 'remove', path: 'labels.toString', before: 'shown' }],
    });
    expect(await seam.agent.call('diff', { store: 'api', at1: created!.id, at2: added!.id })).toEqual({
      store: 'api#1',
      diff: [{ op: 'add', path: 'labels.toString', after: 'shown' }],
    });
    expect(await seam.agent.call('diff', { store: 'api', at1: added!.id, at2: removed!.id })).toEqual({
      store: 'api#1',
      diff: [{ op: 'remove', path: 'labels.toString', before: 'shown' }],
    });
  });
});
