import { defineConfig, devices } from '@playwright/test';

// The seam 2 smoke test (docs/agents/testing.md). Its fixtures start the
// dev server and the daemon themselves, each on a random free port.
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  forbidOnly: !!process.env['CI'],
  retries: 0,
  reporter: 'list',
  // Includes the dev server's first build.
  timeout: 120_000,
  expect: { timeout: 10_000 },
  use: { ...devices['Desktop Chrome'], trace: 'retain-on-failure' },
});
