import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { appUrl, connectAgent, freePort, linkTo, reconnect, startDaemon, type Agent, type Daemon, type Entry, type Link } from './testing/harness';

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

describe('while the daemon is down', { timeout: 2 * reconnect.timeout + 5_000 }, () => {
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

  async function openLink(): Promise<Link> {
    link = await linkTo(port);
    return link;
  }

  it('sends the changes made before the daemon started once it does, and warns once', async () => {
    const link = await openLink();
    const cart = openApp({ url: link.url });
    cart.add(1);
    cart.add(2);
    await expect.poll(() => link.failedConnects(), reconnect).toBeGreaterThanOrEqual(3);

    const agent = await startDaemonAndAgent();

    const [, first] = await agent.entries([{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }], {}, reconnect);
    expect(await agent.call('get_state', { store: 'cart', path: 'total' })).toBe(3);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: first!.id })).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("can't reach the daemon"));
  });

  it('sends the changes made while the daemon restarted to the new daemon', async () => {
    let agent = await startDaemonAndAgent();
    const link = await openLink();
    const cart = openApp({ url: link.url });
    cart.add(1);
    await agent.entries([{ kind: 'created' }, { kind: 'change' }]);

    await agent.close();
    await daemon!.stop();
    await expect.poll(() => warn).toHaveBeenCalled();
    cart.add(2);
    cart.add(3);
    await expect.poll(() => link.failedConnects(), reconnect).toBeGreaterThanOrEqual(2);
    agent = await startDaemonAndAgent();

    const [created, first] = await agent.entries(
      [{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }],
      {},
      reconnect,
    );
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: created!.id })).toBe(1);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: first!.id })).toBe(3);
    expect(await agent.call('get_state', { store: 'cart', path: 'total' })).toBe(6);
    expect(await agent.call('list_stores')).toMatchObject([{ id: 'cart#1', destroyedAt: null }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps only the newest changes when more pile up than the buffer holds', async () => {
    const cart = openApp();
    for (let change = 0; change < 1_500; change += 1) cart.add(1);

    const agent = await startDaemonAndAgent();

    await expect.poll(() => agent.call('get_state', { store: 'cart', path: 'total' }), reconnect).toBe(1_500);
    const {
      entries: [created],
    } = (await agent.call('list_entries', { kind: ['created'] })) as { entries: Entry[] };
    const {
      entries: [first],
    } = (await agent.call('list_entries', { since: created!.id, limit: 1 })) as { entries: Entry[] };
    expect(created).toMatchObject({ kind: 'created' });
    expect(first).toMatchObject({ kind: 'change' });
    const { total: kept } = (await agent.call('summarize_entries', { kind: ['change'] })) as { total: number };
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(1_500);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: created!.id })).toBe(1_500 - kept);
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: first!.id })).toBe(1_500 - kept + 1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('carries on in the same log when the connection drops but the daemon stays up', async () => {
    const agent = await startDaemonAndAgent();
    const link = await openLink();
    const cart = openApp({ url: link.url });
    cart.add(1);
    await agent.entries([{ kind: 'created' }, { kind: 'change' }]);

    link.cut();
    await expect.poll(() => warn).toHaveBeenCalled();
    cart.add(2);
    link.restore();

    await expect.poll(() => agent.call('get_state', { store: 'cart', path: 'total' }), reconnect).toBe(3);
    expect(await agent.call('list_entries')).toMatchObject({ entries: [{ kind: 'created' }, { kind: 'change' }, { kind: 'change' }] });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('brings a daemon that stayed up up to date when the buffer dropped changes', async () => {
    const agent = await startDaemonAndAgent();
    const link = await openLink();
    const cart = openApp({ url: link.url, snapshotEvery: 100_000 });
    cart.add(1);
    const [, first] = await agent.entries([{ kind: 'created' }, { kind: 'change' }]);

    link.cut();
    await expect.poll(() => warn).toHaveBeenCalled();
    cart.applyCoupon('SAVE10');
    for (let change = 0; change < 1_500; change += 1) cart.add(1);
    link.restore();

    await expect.poll(() => agent.call('get_state', { store: 'cart' }), reconnect).toEqual({ total: 1_501, coupon: 'SAVE10' });
    expect(await agent.call('get_state', { store: 'cart', path: 'total', at: first!.id })).toBe(1);
    expect(await agent.call('list_stores')).toMatchObject([{ id: 'cart#1', destroyedAt: null }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
