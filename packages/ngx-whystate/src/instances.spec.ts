import { Component, Directive, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { withWhyState } from './public-api';
import { useSeamOne } from './testing/harness';

const CartStore = signalStore(
  withState({ total: 0 }),
  withMethods((store) => ({
    add(price: number): void {
      patchState(store, (state) => ({ total: state.total + price }));
    },
  })),
  withWhyState('cart'),
);

@Component({
  selector: 'app-cart',
  template: `<p>{{ cart.total() }}</p>`,
  providers: [CartStore],
})
class CartComponent {
  readonly cart = inject(CartStore);
}

@Directive()
class HostDirective {}

@Component({
  selector: 'app-hosted-cart',
  template: '',
  hostDirectives: [HostDirective],
  providers: [CartStore],
})
class HostedCartComponent {
  readonly cart = inject(CartStore);
}

@Directive({ selector: '[appCart]', providers: [CartStore] })
class CartDirective {
  readonly cart = inject(CartStore);
}

@Component({
  selector: 'app-page',
  imports: [HostedCartComponent, CartDirective],
  template: `<app-hosted-cart /><p appCart></p>`,
})
class PageComponent {}

describe('store instances', () => {
  const seam = useSeamOne();

  it('tells two live instances apart, with the component that provides them', async () => {
    const first = TestBed.createComponent(CartComponent);
    const second = TestBed.createComponent(CartComponent);
    first.componentInstance.cart.add(3);
    second.componentInstance.cart.add(4);

    await expect.poll(() => seam.agent.call('list_stores')).toMatchObject([
      { id: 'cart#1', name: 'cart', component: 'CartComponent', destroyedAt: null },
      { id: 'cart#2', name: 'cart', component: 'CartComponent', destroyedAt: null },
    ]);
    expect(await seam.agent.call('get_state', { store: 'cart#1' })).toEqual({ total: 3 });
    expect(await seam.agent.call('get_state', { store: 'cart#2' })).toEqual({ total: 4 });
  });

  it('names a component that has host directives, and no component for a directive on a plain element', async () => {
    TestBed.createComponent(PageComponent);

    await expect.poll(() => seam.agent.call('list_stores')).toMatchObject([
      { id: 'cart#1', component: 'HostedCartComponent' },
      { id: 'cart#2', component: null },
    ]);
  });

  it('records the creation and destruction of an instance in the log', async () => {
    const first = TestBed.createComponent(CartComponent);
    first.componentInstance.cart.add(3);
    first.destroy();
    const second = TestBed.createComponent(CartComponent);
    second.componentInstance.cart.add(4);

    await expect.poll(() => seam.agent.call('list_stores', { includeDestroyed: true })).toMatchObject([
      { id: 'cart#1', component: 'CartComponent', destroyedAt: expect.any(String) },
      { id: 'cart#2', component: 'CartComponent', destroyedAt: null },
    ]);
    const [created, , destroyed] = await seam.agent.entries([
      { store: 'cart#1', kind: 'created', component: 'CartComponent' },
      { store: 'cart#1', kind: 'change', paths: ['total'] },
      { store: 'cart#1', kind: 'destroyed' },
      { store: 'cart#2', kind: 'created', component: 'CartComponent' },
      { store: 'cart#2', kind: 'change', paths: ['total'] },
    ]);
    expect(await seam.agent.call('get_entry', { id: destroyed!.id })).toMatchObject({
      id: destroyed!.id,
      store: 'cart#1',
      kind: 'destroyed',
      component: 'CartComponent',
    });
    expect(await seam.agent.call('get_state', { store: 'cart#1' })).toEqual({ total: 3 });
    expect(await seam.agent.call('get_state', { store: 'cart', at: created!.id })).toEqual({ total: 0 });
  });

  it('picks the sole live instance for a bare store name, the last one if none is alive, or asks the agent to choose', async () => {
    const first = TestBed.createComponent(CartComponent);
    const second = TestBed.createComponent(CartComponent);
    first.componentInstance.cart.add(3);
    second.componentInstance.cart.add(4);

    await expect.poll(() => seam.agent.call('list_stores')).toHaveLength(2);
    expect(await seam.agent.callError('get_state', { store: 'cart' })).toContain('cart has 2 live instances: cart#1, cart#2');

    first.destroy();
    await expect.poll(() => seam.agent.call('get_state', { store: 'cart' })).toEqual({ total: 4 });

    second.destroy();
    await expect.poll(() => seam.agent.call('list_stores')).toEqual([]);
    expect(await seam.agent.call('get_state', { store: 'cart' })).toEqual({ total: 4 });
  });
});
