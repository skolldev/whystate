import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { withWhyState } from './public-api';
import { useSeamOne } from './testing/harness';

class Money {
  constructor(
    readonly amount: number,
    readonly currency: string,
  ) {}
}

const OrderStore = signalStore(
  { providedIn: 'root' },
  withState({
    placedAt: null as Date | null,
    quantities: new Map<string, number>(),
    tags: new Set<string>(),
    total: new Money(0, 'EUR'),
  }),
  withMethods((store) => ({
    place(at: Date): void {
      patchState(store, { placedAt: at });
    },
    setQuantity(item: string, quantity: number): void {
      patchState(store, (state) => ({ quantities: new Map(state.quantities).set(item, quantity) }));
    },
    charge(total: Money): void {
      patchState(store, { total });
    },
    tag(tag: string): void {
      patchState(store, (state) => ({ tags: new Set(state.tags).add(tag) }));
    },
  })),
  withWhyState('order'),
);

interface TreeNode {
  name: string;
  parent: TreeNode | null;
  children: TreeNode[];
}

const WidgetStore = signalStore(
  { providedIn: 'root' },
  withState({ onDone: null as (() => void) | null, tree: null as TreeNode | null, odd: null as unknown }),
  withMethods((store) => ({
    setCallback(onDone: () => void): void {
      patchState(store, { onDone });
    },
    setTree(tree: TreeNode): void {
      patchState(store, { tree });
    },
    setOdd(odd: unknown): void {
      patchState(store, { odd });
    },
  })),
  withWhyState('widget', { exclude: ['odd.cache', 'odd.rows[*].blob'] }),
);

const ContactsStore = signalStore(
  { providedIn: 'root' },
  withState({ byEmail: {} as Record<string, { phone: string }>, notes: {} as Record<string, string> }),
  withMethods((store) => ({
    load(byEmail: Record<string, { phone: string }>, notes: Record<string, string>): void {
      patchState(store, { byEmail, notes });
    },
  })),
  withWhyState('contacts', { exclude: ['byEmail["ada@example.com"].phone', 'notes["*"]'] }),
);

describe('state that is not plain JSON', () => {
  const seam = useSeamOne();

  it('tags a Date with its type', async () => {
    TestBed.inject(OrderStore).place(new Date('2026-12-12T10:00:00.000Z'));

    await expect
      .poll(() => seam.agent.call('get_state', { store: 'order', path: 'placedAt' }))
      .toEqual({ $type: 'Date', value: '2026-12-12T10:00:00.000Z' });
  });

  it('tags a Map with its type and keeps its entries', async () => {
    const order = TestBed.inject(OrderStore);
    order.setQuantity('apple', 3);
    order.setQuantity('pear', 1);

    await expect.poll(() => seam.agent.call('get_state', { store: 'order', path: 'quantities' })).toEqual({
      $type: 'Map',
      entries: [
        ['apple', 3],
        ['pear', 1],
      ],
    });
  });

  it('tags a Set with its type and keeps its values', async () => {
    const order = TestBed.inject(OrderStore);
    order.tag('gift');
    order.tag('express');

    await expect
      .poll(() => seam.agent.call('get_state', { store: 'order', path: 'tags' }))
      .toEqual({ $type: 'Set', values: ['gift', 'express'] });
  });

  it('keeps the class name of a class instance', async () => {
    TestBed.inject(OrderStore).charge(new Money(12, 'EUR'));

    await expect
      .poll(() => seam.agent.call('get_state', { store: 'order', path: 'total' }))
      .toEqual({ $class: 'Money', amount: 12, currency: 'EUR' });
    expect(await seam.agent.call('get_state', { store: 'order', path: 'total.amount' })).toBe(12);
  });

  it('keeps the class, name and message of an error', async () => {
    TestBed.inject(WidgetStore).setOdd(new TypeError('price is not a number'));

    await expect
      .poll(() => seam.agent.call('get_state', { store: 'widget', path: 'odd' }))
      .toEqual({ $class: 'TypeError', name: 'TypeError', message: 'price is not a number' });
  });

  it('replaces a function with a marker', async () => {
    TestBed.inject(WidgetStore).setCallback(function notify() {});

    await expect
      .poll(() => seam.agent.call('get_state', { store: 'widget', path: 'onDone' }))
      .toEqual({ $type: 'Function', name: 'notify' });
  });

  it('replaces a circular reference with a marker that points back to the value it repeats', async () => {
    const root: TreeNode = { name: 'root', parent: null, children: [] };
    root.children.push({ name: 'leaf', parent: root, children: [] });
    TestBed.inject(WidgetStore).setTree(root);

    await expect.poll(() => seam.agent.call('get_state', { store: 'widget', path: 'tree' })).toEqual({
      name: 'root',
      parent: null,
      children: [{ name: 'leaf', parent: { $type: 'Circular', path: 'tree' }, children: [] }],
    });
  });

  it('points a circular reference inside a Map at a path get_state accepts', async () => {
    const node: { name: string; self?: unknown } = { name: 'a' };
    node.self = node;
    TestBed.inject(WidgetStore).setOdd(new Map([['a', node]]));

    await expect
      .poll(() => seam.agent.call('get_state', { store: 'widget', path: 'odd.entries[0][1].self' }))
      .toEqual({ $type: 'Circular', path: 'odd.entries[0][1]' });
    expect(await seam.agent.call('get_state', { store: 'widget', path: 'odd.entries[0][1].name' })).toBe('a');
  });

  it('records values JSON would lose or choke on, and keeps capturing', async () => {
    const widget = TestBed.inject(WidgetStore);
    const broken = Object.defineProperty({ ok: 1 }, 'bad', {
      enumerable: true,
      get() {
        throw new Error('nope');
      },
    });
    widget.setOdd({ notANumber: NaN, tooBig: Infinity, huge: 12n, broken });

    await expect.poll(() => seam.agent.call('get_state', { store: 'widget', path: 'odd' })).toEqual({
      notANumber: { $type: 'Number', value: 'NaN' },
      tooBig: { $type: 'Number', value: 'Infinity' },
      huge: { $type: 'BigInt', value: '12' },
      broken: { ok: 1, bad: { $type: 'Unserializable', reason: 'nope' } },
    });

    widget.setCallback(() => undefined);
    await expect.poll(() => seam.agent.call('get_state', { store: 'widget', path: 'onDone' })).toEqual({
      $type: 'Function',
      name: '(anonymous)',
    });
  });

  it('keeps excluded paths out of the log', async () => {
    TestBed.inject(WidgetStore).setOdd({
      cache: { big: 'x'.repeat(1000) },
      rows: [
        { id: 1, blob: 'aaa' },
        { id: 2, blob: 'bbb' },
      ],
      kept: true,
    });

    await expect.poll(() => seam.agent.call('get_state', { store: 'widget', path: 'odd' })).toEqual({
      cache: { $type: 'Excluded' },
      rows: [
        { id: 1, blob: { $type: 'Excluded' } },
        { id: 2, blob: { $type: 'Excluded' } },
      ],
      kept: true,
    });
  });

  it('excludes a key a path has to quote, and only that key', async () => {
    TestBed.inject(ContactsStore).load(
      { 'ada@example.com': { phone: '1' }, 'bob@example.com': { phone: '2' } },
      { '*': 'starred', other: 'kept' },
    );

    await expect.poll(() => seam.agent.call('get_state', { store: 'contacts' })).toEqual({
      byEmail: { 'ada@example.com': { phone: { $type: 'Excluded' } }, 'bob@example.com': { phone: '2' } },
      notes: { '*': { $type: 'Excluded' }, other: 'kept' },
    });
  });
});
