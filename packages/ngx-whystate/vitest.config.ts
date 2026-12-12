import { defineConfig } from 'vitest/config';

// Workspace packages resolve to their TypeScript sources, so tests need no build.
const conditions = ['source', 'node', 'import', 'module', 'default'];

export default defineConfig({
  resolve: { conditions },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['src/test-setup.ts'],
    include: ['src/**/*.spec.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // Changes reach the daemon asynchronously, and the app retries with backoff.
    expect: { poll: { timeout: 5_000 } },
  },
});
