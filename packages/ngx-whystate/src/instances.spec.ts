import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { connectAgent, startDaemon, type Agent, type Daemon } from './testing/harness';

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

describe('store instances', () => {
  let daemon: Daemon;
  let agent: Agent;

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

  it('tells two live instances apart, with the component that provides them', async () => {
    const first = TestBed.createComponent(CartComponent);
    const second = TestBed.createComponent(CartComponent);
    first.componentInstance.cart.add(3);
    second.componentInstance.cart.add(4);

    await expect.poll(() => agent.call('list_stores')).toMatchObject([
      { store: 'cart#1', name: 'cart', instance: 1, component: 'CartComponent', alive: true },
      { store: 'cart#2', name: 'cart', instance: 2, component: 'CartComponent', alive: true },
    ]);
    expect(await agent.call('get_state', { store: 'cart#1' })).toEqual({ total: 3 });
    expect(await agent.call('get_state', { store: 'cart#2' })).toEqual({ total: 4 });
  });

  it('records the creation and destruction of an instance in the log', async () => {
    const first = TestBed.createComponent(CartComponent);
    first.componentInstance.cart.add(3);
    first.destroy();
    const second = TestBed.createComponent(CartComponent);
    second.componentInstance.cart.add(4);

    await expect.poll(() => agent.call('list_stores')).toMatchObject([
      { store: 'cart#1', component: 'CartComponent', alive: false, destroyedAt: expect.any(String) },
      { store: 'cart#2', component: 'CartComponent', alive: true, destroyedAt: null },
    ]);
    expect(await agent.call('list_changes')).toMatchObject([
      { id: 1, store: 'cart#1', kind: 'created', component: 'CartComponent' },
      { id: 2, store: 'cart#1', kind: 'change', paths: ['total'] },
      { id: 3, store: 'cart#1', kind: 'destroyed' },
      { id: 4, store: 'cart#2', kind: 'created', component: 'CartComponent' },
      { id: 5, store: 'cart#2', kind: 'change', paths: ['total'] },
    ]);
    expect(await agent.call('get_change', { id: 3 })).toMatchObject({ id: 3, store: 'cart#1', kind: 'destroyed', component: 'CartComponent' });
    expect(await agent.call('get_state', { store: 'cart#1' })).toEqual({ total: 3 });
    expect(await agent.call('get_state', { store: 'cart', at: 1 })).toEqual({ total: 0 });
  });

  it('picks the sole live instance for a bare store name, or asks the agent to choose', async () => {
    const first = TestBed.createComponent(CartComponent);
    const second = TestBed.createComponent(CartComponent);
    first.componentInstance.cart.add(3);
    second.componentInstance.cart.add(4);

    await expect.poll(() => agent.call('list_stores')).toHaveLength(2);
    expect(await agent.callError('get_state', { store: 'cart' })).toContain('cart has 2 live instances: cart#1, cart#2');

    first.destroy();
    await expect.poll(() => agent.call('get_state', { store: 'cart' })).toEqual({ total: 4 });

    second.destroy();
    await expect
      .poll(() => agent.callError('get_state', { store: 'cart' }))
      .toContain('cart has no live instance, and 2 destroyed ones: cart#1, cart#2');
  });
});
