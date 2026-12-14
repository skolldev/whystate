import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, RouterOutlet } from '@angular/router';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { ids, useSeamOne } from './testing/harness';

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
  const seam = useSeamOne({ provide: false });

  function setUpWithRouter() {
    TestBed.configureTestingModule({
      providers: [
        provideWhyState({ url: seam.daemon.url }),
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

    const [, navigation, change] = await seam.agent.entries([
      { kind: 'created', store: 'cart#1' },
      { kind: 'navigation', route: '/products' },
      { kind: 'change', store: 'cart#1', paths: ['coupon'], route: '/products' },
    ]);
    expect(await seam.agent.call('get_entry', { id: change!.id })).toMatchObject({
      id: change!.id,
      kind: 'change',
      route: '/products',
    });
    expect(await seam.agent.call('get_entry', { id: navigation!.id })).toMatchObject({
      id: navigation!.id,
      kind: 'navigation',
      route: '/products',
    });
  });

  it('attributes each change to the page it happened on, after redirects', async () => {
    const { cart, router } = setUpWithRouter();
    cart.applyCoupon('EARLY');
    await router.navigateByUrl('/products');
    cart.applyCoupon('SAVE10');
    await router.navigateByUrl('/basket?step=2');
    cart.applyCoupon('SAVE20');

    const [created, early, , onProducts, toCheckout, onCheckout] = await seam.agent.entries([
      { kind: 'created' },
      { kind: 'change', route: null },
      { kind: 'navigation', route: '/products' },
      { kind: 'change', route: '/products' },
      { kind: 'navigation', route: '/checkout?step=2' },
      { kind: 'change', route: '/checkout?step=2' },
    ]);
    // A path filter keeps only that store's changes; each still says where it happened.
    const coupons = await seam.agent.call('list_entries', { path: 'coupon' });
    expect(coupons).toMatchObject({
      entries: [
        { kind: 'change', route: null },
        { kind: 'change', route: '/products' },
        { kind: 'change', route: '/checkout?step=2' },
      ],
    });
    expect(ids(coupons)).toEqual(ids([early, onProducts, onCheckout]));
    // A store filter leaves navigations out.
    expect(ids(await seam.agent.call('list_entries', { store: 'cart' }))).toEqual(
      ids([created, early, onProducts, onCheckout]),
    );
    // The state as of a navigation is the state the new page started with.
    expect(await seam.agent.call('get_state', { store: 'cart', path: 'coupon', at: toCheckout!.id })).toBe('SAVE10');
  });

  it('records changes a page makes while it starts up on that page', async () => {
    const { router } = setUpWithRouter();
    TestBed.createComponent(RouterOutletHost).detectChanges();
    await router.navigateByUrl('/products');
    await router.navigateByUrl('/order');

    await seam.agent.entries([
      { kind: 'created', store: 'cart#1' },
      { kind: 'navigation', route: '/products' },
      { kind: 'navigation', route: '/order' },
      { kind: 'created', store: 'order#1' },
      { kind: 'change', store: 'order#1', route: '/order' },
    ]);
  });

  it('records no navigations and no route in an app without the router', async () => {
    TestBed.configureTestingModule({ providers: [provideWhyState({ url: seam.daemon.url })] });
    TestBed.inject(CartStore).applyCoupon('SAVE10');

    await seam.agent.entries([{ kind: 'created' }, { kind: 'change', route: null }]);
    expect(await seam.agent.call('list_entries')).toMatchObject({ total: 2, entries: [{}, {}] });
  });
});
