import { defineConfig } from 'vitest/config';

// The runner config for `ng test` (the `@angular/build:unit-test` builder), not
// a standalone Vitest config: running `vitest` directly skips the Angular
// compiler, and decorators fail. The builder owns test discovery and TestBed
// setup; this file only adds what seam 1 needs on top.

// Workspace packages resolve to their TypeScript sources, so tests need no build.
const conditions = ['source', 'node', 'import', 'module', 'default'];

export default defineConfig({
  resolve: { conditions },
  test: {
    environment: 'jsdom',
    // The builder defaults to sharing one module graph across spec files.
    isolate: true,
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // Changes reach the daemon asynchronously, and the app retries with backoff.
    expect: { poll: { timeout: 5_000 } },
  },
});
