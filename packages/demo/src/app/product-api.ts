import { Injectable } from '@angular/core';
import { map, timer, type Observable } from 'rxjs';

export interface Product {
  name: string;
  price: number;
}

const PRODUCTS: Product[] = [
  { name: 'apple', price: 3 },
  { name: 'apricot', price: 5 },
  { name: 'banana', price: 2 },
  { name: 'cherry', price: 7 },
  { name: 'pear', price: 4 },
];

/**
 * A fake backend with fixed delays. A search answers sooner than the featured
 * products, so refreshing both at once has the search's answer arrive while
 * both are in flight.
 */
@Injectable({ providedIn: 'root' })
export class ProductApi {
  static readonly searchDelay = 300;
  static readonly featuredDelay = 900;

  search(query: string): Observable<Product[]> {
    return timer(ProductApi.searchDelay).pipe(map(() => PRODUCTS.filter((product) => product.name.includes(query))));
  }

  featured(): Promise<Product[]> {
    return new Promise((resolve) => setTimeout(() => resolve(PRODUCTS.slice(-2)), ProductApi.featuredDelay));
  }
}
