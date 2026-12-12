import type { ApplicationConfig } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideWhyState } from 'ngx-whystate';
import { Shop } from './shop';

/**
 * The daemon `provideWhyState()` connects to: the default one
 * (`npx whystate`), or another, given in full as `?daemon=` in the page's
 * address, such as `?daemon=ws://127.0.0.1:5000/app`. The smoke test uses it
 * to reach a daemon on a random port.
 */
const daemon = new URLSearchParams(location.search).get('daemon') ?? undefined;

export const appConfig: ApplicationConfig = {
  providers: [
    // With the router, each change carries the route it happened on.
    provideRouter([{ path: '', component: Shop }]),
    // Does nothing outside dev mode: a production build has no whystate code.
    provideWhyState({ url: daemon }),
  ],
};
