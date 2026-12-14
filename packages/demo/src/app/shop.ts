import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { injectDispatch } from '@ngrx/signals/events';
import { causedBy } from 'ngx-whystate';
import { CartStore, cartEvents } from './cart.store';
import { CatalogStore } from './catalog.store';

@Component({
  selector: 'app-shop',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'emptyCart()' },
  template: `
    <h1>Fruit shop</h1>

    <section aria-label="Catalog">
      <h2>Catalog</h2>
      <form (submit)="$event.preventDefault(); catalog.search(query())">
        <input aria-label="Search" [value]="query()" (input)="query.set($any($event.target).value)" />
        <button type="submit">Search</button>
        <button type="button" (click)="refresh()">Refresh all</button>
      </form>
      @if (catalog.searching()) {
        <p>Searching…</p>
      }
      <ul aria-label="Results">
        @for (product of catalog.results(); track product.name) {
          <li>
            {{ product.name }}, {{ product.price }}
            <button type="button" (click)="cart.itemAdded(product)">Add {{ product.name }}</button>
          </li>
        }
      </ul>
      <h3>Featured</h3>
      <ul aria-label="Featured">
        @for (product of catalog.featured(); track product.name) {
          <li>{{ product.name }}, {{ product.price }}</li>
        }
      </ul>
    </section>

    <section aria-label="Cart">
      <h2>Cart</h2>
      <ul aria-label="Cart items">
        @for (item of cartStore.items(); track $index) {
          <li>{{ item.name }}</li>
        }
      </ul>
      <p>Total: <output aria-label="Total">{{ cartStore.total() }}</output></p>
      <p>Orders: <output aria-label="Orders">{{ cartStore.orders() }}</output></p>
      <button type="button" (click)="cartStore.checkout()" [disabled]="cartStore.items().length === 0">Checkout</button>
      <p>Press Escape to empty the cart.</p>
    </section>
  `,
})
export class Shop {
  protected readonly catalog = inject(CatalogStore);
  protected readonly cartStore = inject(CartStore);
  protected readonly cart = injectDispatch(cartEvents);
  protected readonly query = signal('');

  /**
   * Empties the cart from a DOM listener rather than a store method, so the
   * change is named with `causedBy`: its chain is `Escape key > [Cart] cleared`.
   */
  protected emptyCart(): void {
    causedBy('Escape key', () => this.cart.cleared());
  }

  /** Starts a search and loads the featured products at once, so both are in flight together. */
  protected refresh(): void {
    this.catalog.search(this.query());
    void this.catalog.loadFeatured();
  }
}
