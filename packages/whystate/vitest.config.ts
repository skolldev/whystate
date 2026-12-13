import { defineConfig } from 'vitest/config';

// Seam 3: a recorded session file in, MCP answers out. See `docs/agents/testing.md`.
export default defineConfig({
  test: {
    include: ['test/**/*.spec.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
