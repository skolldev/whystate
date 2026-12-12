import { makeEnvironmentProviders, provideEnvironmentInitializer, inject, type EnvironmentProviders } from '@angular/core';
import { WHYSTATE_OPTIONS, WhyStateConnection, type WhyStateOptions } from './connection';
import { recordEvents } from './record-events';
import { recordNavigations } from './record-navigations';

/**
 * Connects the app to the whystate daemon. Add it once to the app config;
 * every store with `withWhyState()` then reports to the daemon, and so do the
 * router's navigations if the app uses the router, and the NgRx events
 * dispatched if it uses the events plugin. Does nothing outside dev mode.
 */
export function provideWhyState(options: WhyStateOptions = {}): EnvironmentProviders {
  // The work sits inside the check rather than after an early return: esbuild
  // drops a dead branch before tree shaking, but not code after a return, so
  // only this shape keeps the connection and recorders out of production bundles.
  if (typeof ngDevMode === 'undefined' || ngDevMode) {
    return makeEnvironmentProviders([
      { provide: WHYSTATE_OPTIONS, useValue: options },
      { provide: WhyStateConnection, useFactory: () => new WhyStateConnection() },
      // Connect at startup, so the session shows up before any store exists.
      provideEnvironmentInitializer(() => inject(WhyStateConnection)),
      provideEnvironmentInitializer(recordNavigations),
      provideEnvironmentInitializer(recordEvents),
    ]);
  }
  return makeEnvironmentProviders([]);
}
