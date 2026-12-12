import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { connectAgent, freePort, startDaemon, stopDaemonOnPort, type Agent, type Daemon } from './testing/harness';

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
  let daemon: Daemon;
  let agent: Agent;

  // A fresh daemon per test, so each test starts with an empty log.
  beforeEach(async () => {
    daemon = await startDaemon();
    agent = await connectAgent(daemon.port);
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: daemon.url })] });
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await agent?.close();
    await daemon?.stop();
  });

  it('lists the connected session', async () => {
    TestBed.inject(CartStore);

    await expect.poll(() => agent.call('list_sessions')).toMatchObject([{ connected: true, mostRecentlyActive: true }]);
  });

  it('lists the store instance, with no component for a store provided in root', async () => {
    TestBed.inject(CartStore);

    await expect
      .poll(() => agent.call('list_stores'))
      .toMatchObject([{ store: 'cart#1', name: 'cart', instance: 1, component: null, alive: true }]);
  });

  it('returns the current state of a store after its methods run', async () => {
    const cart = TestBed.inject(CartStore);
    cart.addItem('apple', 3);
    cart.addItem('pear', 4);

    await expect.poll(() => agent.call('get_state', { store: 'cart' })).toEqual({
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

    await expect.poll(() => agent.call('get_state', { store: 'cart#1', path: 'total' })).toBe(3);
    expect(await agent.call('get_state', { store: 'cart', path: 'items[0].name' })).toBe('apple');
    expect(await agent.call('get_state', { store: 'cart', path: 'items.0' })).toEqual({ name: 'apple', price: 3 });
    expect(await agent.callError('get_state', { store: 'cart', path: 'items[1].name' })).toContain(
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
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: `ws://127.0.0.1:${port}/app` })] });
    TestBed.inject(CartStore).addItem('apple', 3);

    await expect.poll(() => firstAgent.call('get_state', { store: 'cart', path: 'total' })).toBe(3);
    await firstAgent.close();

    const secondAgent = await connectAgent(port);
    expect(await secondAgent.call('get_state', { store: 'cart', path: 'total' })).toBe(3);
    await secondAgent.close();
  });
});
