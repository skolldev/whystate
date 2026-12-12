import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { appUrl, connectAgent, freePort, linkTo, startDaemon, type Agent, type Daemon, type Link } from './testing/harness';

const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ total: 0, coupon: null as string | null }),
  withMethods((store) => ({
    add(price: number): void {
      patchState(store, (state) => ({ total: state.total + price }));
    },
    applyCoupon(coupon: string): void {
      patchState(store, { coupon });
    },
  })),
  withWhyState('cart'),
);

describe('while the daemon is down', () => {
  let port: number;
  let daemon: Daemon | undefined;
  let agent: Agent | undefined;
  let link: Link | undefined;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    port = await freePort();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await agent?.close();
    await daemon?.stop();
    await link?.close();
    agent = daemon = link = undefined;
    warn.mockRestore();
  });

  function openApp(options: { url?: string; snapshotEvery?: number } = {}) {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: appUrl(port), ...options })] });
    return TestBed.inject(CartStore);
  }

  async function startDaemonAndAgent(): Promise<Agent> {
    daemon = await startDaemon({ port });
    agent = await connectAgent(port);
    return agent;
  }

  /** Lets the app fail to connect a few times. */
  function retryAFewTimes(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 1_600));
  }

  it('sends the changes made before the daemon started once it does, and warns once', async () => {
    const cart = openApp();
    cart.add(1);
    cart.add(2);
    await retryAFewTimes();

    const agent = await startDaemonAndAgent();

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, kind: 'change' },
      { id: 3, kind: 'change' },
    ]);
    expect(await agent.call('get_state', { store: 'cart', path: 'total' })).toBe(3);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: 2 })).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("can't reach the daemon"));
  });

  it('sends the changes made while the daemon restarted to the new daemon', async () => {
    let agent = await startDaemonAndAgent();
    const cart = openApp();
    cart.add(1);
    await expect.poll(() => agent.call('list_changes')).toMatchObject([{ kind: 'created' }, { id: 2, kind: 'change' }]);

    await agent.close();
    await daemon!.stop();
    await expect.poll(() => warn).toHaveBeenCalled();
    cart.add(2);
    cart.add(3);
    await retryAFewTimes();
    agent = await startDaemonAndAgent();

    // The new daemon's history starts at the restart, from the state the old one last had.
    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, kind: 'change' },
      { id: 3, kind: 'change' },
    ]);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: 1 })).toBe(1);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: 2 })).toBe(3);
    expect(await agent.call('get_state', { store: 'cart', path: 'total' })).toBe(6);
    expect(await agent.call('list_stores')).toMatchObject([{ store: 'cart#1', alive: true }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps only the newest changes when more pile up than the buffer holds', async () => {
    const cart = openApp();
    for (let change = 0; change < 1_500; change += 1) cart.add(1);

    const agent = await startDaemonAndAgent();

    await expect.poll(() => agent.call('get_state', { store: 'cart', path: 'total' })).toBe(1_500);
    const entries = (await agent.call('list_changes', { limit: 1_000 })) as { kind: string }[];
    expect(entries[0]).toMatchObject({ id: 1, kind: 'created' });
    const kept = entries.filter((entry) => entry.kind === 'change').length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(1_500);
    // The instance starts at the state the dropped changes led to, so the ones kept still add up.
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: 1 })).toBe(1_500 - kept);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: 2 })).toBe(1_500 - kept + 1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('carries on in the same log when the connection drops but the daemon stays up', async () => {
    const agent = await startDaemonAndAgent();
    link = await linkTo(port);
    const cart = openApp({ url: link.url });
    cart.add(1);
    await expect.poll(() => agent.call('list_changes')).toMatchObject([{ kind: 'created' }, { id: 2, kind: 'change' }]);

    link.cut();
    await expect.poll(() => warn).toHaveBeenCalled();
    cart.add(2);
    link.restore();

    await expect.poll(() => agent.call('get_state', { store: 'cart', path: 'total' })).toBe(3);
    // The store's announcement on reconnect matches what the daemon has, so it adds no entry.
    expect(await agent.call('list_changes')).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, kind: 'change' },
      { id: 3, kind: 'change' },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('brings a daemon that stayed up up to date when the buffer dropped changes', async () => {
    const agent = await startDaemonAndAgent();
    link = await linkTo(port);
    // No snapshots, which would otherwise repair the state soon after.
    const cart = openApp({ url: link.url, snapshotEvery: 100_000 });
    cart.add(1);
    await expect.poll(() => agent.call('list_changes')).toMatchObject([{ kind: 'created' }, { id: 2, kind: 'change' }]);

    link.cut();
    await expect.poll(() => warn).toHaveBeenCalled();
    // The coupon is the oldest change, so the full buffer drops it.
    cart.applyCoupon('SAVE10');
    for (let change = 0; change < 1_500; change += 1) cart.add(1);
    link.restore();

    await expect.poll(() => agent.call('get_state', { store: 'cart' })).toEqual({ total: 1_501, coupon: 'SAVE10' });
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: 2 })).toBe(1);
    expect(await agent.call('list_stores')).toMatchObject([{ store: 'cart#1', alive: true }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
