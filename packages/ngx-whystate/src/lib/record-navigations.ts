import { DestroyRef, inject } from '@angular/core';
import { LocationStrategy } from '@angular/common';
import { ResolveEnd, Router, ROUTES } from '@angular/router';
import { WhyStateConnection } from './connection';

/**
 * Records the app's navigations, if it uses the router. Runs in an injection
 * context at startup, before the router's first navigation.
 *
 * A route counts from `ResolveEnd`: guards and resolvers have passed and the
 * router is about to create the new page, so changes made while the page
 * starts up are recorded on it rather than on the page before.
 */
export function recordNavigations(): void {
  // `provideRouter()` and `RouterModule.forRoot()` provide ROUTES. Without
  // them, injecting Router would create one the app doesn't use.
  if (inject(ROUTES, { optional: true }) === null) return;
  const connection = inject(WhyStateConnection);
  const locationStrategy = inject(LocationStrategy);
  const subscription = inject(Router).events.subscribe((event) => {
    if (event instanceof ResolveEnd) {
      connection.navigated(event.urlAfterRedirects, absoluteUrl(locationStrategy, event.urlAfterRedirects));
    }
  });
  inject(DestroyRef).onDestroy(() => subscription.unsubscribe());
}

/**
 * The page's absolute URL for a router URL, as the address bar will show it:
 * the location strategy adds the base href, or the `#` of hash routing.
 */
function absoluteUrl(locationStrategy: LocationStrategy, url: string): string | undefined {
  const page = globalThis.location?.href;
  if (page === undefined) return undefined;
  try {
    return new URL(locationStrategy.prepareExternalUrl(url), page).href;
  } catch {
    return undefined;
  }
}
