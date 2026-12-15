import type { ApplicationConfig } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideWhyState } from 'ngx-whystate';
import { Shop } from './shop';

const daemon = new URLSearchParams(location.search).get('daemon') || undefined;

export const appConfig: ApplicationConfig = {
  providers: [
    provideRouter([{ path: '', component: Shop }]),
    provideWhyState({ url: daemon }),
  ],
};
