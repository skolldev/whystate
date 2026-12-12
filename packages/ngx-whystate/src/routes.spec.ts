import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, RouterOutlet } from '@angular/router';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { connectAgent, startDaemon, type Agent, type Daemon } from './testing/harness';

const CartStore = signalStore(
  { providedIn: 'root' },
  withState({ coupon: null as string | null }),
  withMethods((store) => ({
    applyCoupon(coupon: string): void {
      patchState(store, { coupon });
    },
  })),
  withWhyState('cart'),
);

/** A store a page provides. The page starts it as soon as it is created. */
const OrderStore = signalStore(
  withState({ step: 0 }),
  withMethods((store) => ({
    start(): void {
      patchState(store, { step: 1 });
    },
  })),
  withWhyState('order'),
);

@Component({ template: 'order', providers: [OrderStore] })
class OrderPage {
  constructor() {
    inject(OrderStore).start();
  }
}

@Component({ template: 'products' })
class ProductsPage {}

@Component({ template: 'checkout' })
class CheckoutPage {}

@Component({ template: '<router-outlet />', imports: [RouterOutlet] })
class RouterOutletHost {}

describe('route changes', () => {
  let daemon: Daemon;
  let agent: Agent;

  beforeEach(async () => {
    daemon = await startDaemon();
    agent = await connectAgent(daemon.port);
  });

  afterEach(async () => {
    TestBed.resetTestingModule();
    await agent?.close();
    await daemon?.stop();
  });

  function setUpWithRouter() {
    TestBed.configureTestingModule({
      providers: [
        provideWhyState({ url: daemon.url }),
        provideRouter([
          { path: 'products', component: ProductsPage },
          { path: 'checkout', component: CheckoutPage },
          { path: 'basket', redirectTo: 'checkout' },
          { path: 'order', component: OrderPage },
        ]),
      ],
    });
    return { cart: TestBed.inject(CartStore), router: TestBed.inject(Router) };
  }

  it('records a navigation in the log, and the route on each change after it', async () => {
    const { cart, router } = setUpWithRouter();
    await router.navigateByUrl('/products');
    cart.applyCoupon('SAVE10');

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, kind: 'created', store: 'cart#1' },
      { id: 2, kind: 'navigation', route: '/products' },
      { id: 3, kind: 'change', store: 'cart#1', paths: ['coupon'], route: '/products' },
    ]);
    expect(await agent.call('get_change', { id: 3 })).toMatchObject({ id: 3, kind: 'change', route: '/products' });
    expect(await agent.call('get_change', { id: 2 })).toMatchObject({ id: 2, kind: 'navigation', route: '/products' });
  });

  it('attributes each change to the page it happened on, after redirects', async () => {
    const { cart, router } = setUpWithRouter();
    cart.applyCoupon('EARLY');
    await router.navigateByUrl('/products');
    cart.applyCoupon('SAVE10');
    await router.navigateByUrl('/basket?step=2');
    cart.applyCoupon('SAVE20');

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, kind: 'change', route: null },
      { id: 3, kind: 'navigation', route: '/products' },
      { id: 4, kind: 'change', route: '/products' },
      { id: 5, kind: 'navigation', route: '/checkout?step=2' },
      { id: 6, kind: 'change', route: '/checkout?step=2' },
    ]);
    // A path filter keeps only that store's changes; each still says where it happened.
    expect(await agent.call('list_changes', { path: 'coupon' })).toMatchObject([
      { id: 2, route: null },
      { id: 4, route: '/products' },
      { id: 6, route: '/checkout?step=2' },
    ]);
    // A store filter leaves navigations out.
    expect(await agent.call('list_changes', { store: 'cart' })).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, kind: 'change' },
      { id: 4, kind: 'change' },
      { id: 6, kind: 'change' },
    ]);
    // The state as of a navigation is the state the new page started with.
    expect(await agent.call('get_state', { store: 'cart', path: 'coupon', at: 5 })).toBe('SAVE10');
  });

  it('records changes a page makes while it starts up on that page', async () => {
    const { router } = setUpWithRouter();
    TestBed.createComponent(RouterOutletHost).detectChanges();
    await router.navigateByUrl('/products');
    await router.navigateByUrl('/order');

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { kind: 'created', store: 'cart#1' },
      { kind: 'navigation', route: '/products' },
      { kind: 'navigation', route: '/order' },
      { kind: 'created', store: 'order#1' },
      { kind: 'change', store: 'order#1', route: '/order' },
    ]);
  });

  it('records no navigations and no route in an app without the router', async () => {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: daemon.url })] });
    TestBed.inject(CartStore).applyCoupon('SAVE10');

    await expect.poll(() => agent.call('list_changes')).toMatchObject([
      { id: 1, kind: 'created' },
      { id: 2, kind: 'change', route: null },
    ]);
    expect(await agent.call('list_changes')).toHaveLength(2);
  });
});
