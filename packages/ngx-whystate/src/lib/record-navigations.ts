import { DestroyRef, inject } from '@angular/core';
import { LocationStrategy } from '@angular/common';
import { ResolveEnd, Router, ROUTES } from '@angular/router';
import { WhyStateConnection } from './connection';

export function recordNavigations(): void {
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

function absoluteUrl(locationStrategy: LocationStrategy, url: string): string | undefined {
  const page = globalThis.location?.href;
  if (page === undefined) return undefined;
  try {
    return new URL(locationStrategy.prepareExternalUrl(url), page).href;
  } catch {
    return undefined;
  }
}
