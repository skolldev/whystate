import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { appUrl, connectAgent, freePort, stopDaemonOnPort, useSeamOne } from './testing/harness';

const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ items: [] as { name: string; price: number }[], total: 0, coupon: null as string | null }),
  withMethods((store) => ({
    addItem(name: string, price: number): void {
      patchState(store, (state) => ({ items: [...state.items, { name, price }], total: state.total + price }));
    },
  })),
  withWhyState('cart'),
);

describe('one store, visible to an agent', () => {
  const seam = useSeamOne();

  it('lists the connected session', async () => {
    TestBed.inject(CartStore);

    await expect.poll(() => seam.agent.call('list_sessions')).toMatchObject([{ connected: true, mostRecentlyActive: true }]);
  });

  it('lists the store instance, with no component for a store provided in root', async () => {
    TestBed.inject(CartStore);

    await expect
      .poll(() => seam.agent.call('list_stores'))
      .toMatchObject([{ store: 'cart#1', name: 'cart', instance: 1, component: null, alive: true }]);
  });

  it('returns the current state of a store after its methods run', async () => {
    const cart = TestBed.inject(CartStore);
    cart.addItem('apple', 3);
    cart.addItem('pear', 4);

    await expect.poll(() => seam.agent.call('get_state', { store: 'cart' })).toEqual({
      items: [
        { name: 'apple', price: 3 },
        { name: 'pear', price: 4 },
      ],
      total: 7,
      coupon: null,
    });
  });

  it('returns the value at a path in the state', async () => {
    const cart = TestBed.inject(CartStore);
    cart.addItem('apple', 3);

    await expect.poll(() => seam.agent.call('get_state', { store: 'cart#1', path: 'total' })).toBe(3);
    expect(await seam.agent.call('get_state', { store: 'cart', path: 'items[0].name' })).toBe('apple');
    expect(await seam.agent.call('get_state', { store: 'cart', path: 'items.0' })).toEqual({ name: 'apple', price: 3 });
    expect(await seam.agent.callError('get_state', { store: 'cart', path: 'items[1].name' })).toContain(
      'cart#1 has no value at items[1].name',
    );
  });
});

describe('whystate mcp without a running daemon', () => {
  let port: number;

  beforeEach(async () => {
    port = await freePort();
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await stopDaemonOnPort(port);
  });

  it('starts the daemon in the background, which outlives the agent session', async () => {
    const firstAgent = await connectAgent(port);
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: appUrl(port) })] });
    TestBed.inject(CartStore).addItem('apple', 3);

    await expect.poll(() => firstAgent.call('get_state', { store: 'cart', path: 'total' })).toBe(3);
    await firstAgent.close();

    const secondAgent = await connectAgent(port);
    expect(await secondAgent.call('get_state', { store: 'cart', path: 'total' })).toBe(3);
    await secondAgent.close();
  });

  it('starts the daemon with the --max-entries it was given', async () => {
    const agent = await connectAgent(port, { args: ['--max-entries', '5'] });
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: appUrl(port) })] });
    const cart = TestBed.inject(CartStore);
    for (const price of [1, 2, 3, 4, 5, 6]) cart.addItem(`item ${price}`, price);

    // The store's creation and the first change are dropped, leaving the newest 5 changes.
    await expect.poll(() => agent.call('get_state', { store: 'cart', path: 'total' })).toBe(21);
    // Each item is appended to the array, so its change adds that one element.
    const kept = await agent.entries(Array.from({ length: 5 }, (_, index) => ({ kind: 'change', paths: [`items[${index + 1}]`, 'total'] })));
    expect(await agent.call('get_change', { id: kept[0]!.id })).toMatchObject({
      cause: { calls: [{ method: 'addItem', args: ['item 2', 2] }] },
    });
    expect(agent.stderr()).not.toContain('--max-entries');
    await agent.close();
  });
});

describe('whystate mcp --max-entries with a daemon already running', () => {
  const seam = useSeamOne({ provide: false });

  it('says once on stderr that the running daemon keeps its own cap, and how to apply the flag', async () => {
    const agent = await connectAgent(seam.daemon.port, { args: ['--max-entries', '5'] });

    await expect.poll(() => agent.stderr()).toContain('--max-entries 5 does not apply');
    expect(agent.stderr()).toContain('stop that daemon and restart this MCP server');
    await agent.call('list_sessions');
    expect(agent.stderr().match(/does not apply/g)).toHaveLength(1);
    await agent.close();
  });

  it('says nothing about the cap when the flag was not given', async () => {
    // seam.agent was started without --max-entries; a tool call proves its startup check has run.
    await seam.agent.call('list_sessions');

    expect(seam.agent.stderr()).not.toContain('--max-entries');
  });
});
