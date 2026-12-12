import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { signalStore, withState } from '@ngrx/signals';
import { provideWhyState, withWhyState } from './public-api';
import { connectAgent, startDaemon, type Agent, type Daemon } from './testing/harness';

const CartStore = signalStore(withState({ total: 0 }), withWhyState('cart'));

@Component({
  selector: 'app-cart',
  template: `<p>{{ cart.total() }}</p>`,
  providers: [CartStore],
})
class CartComponent {
  readonly cart = inject(CartStore);
}

describe('a store provided by a component', () => {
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

  it('lists the store instance the component created', async () => {
    const fixture = TestBed.createComponent(CartComponent);
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('0');
    await expect
      .poll(() => agent.call('list_stores'))
      .toMatchObject([{ store: 'cart#1', name: 'cart', instance: 1, alive: true }]);
  });
});
