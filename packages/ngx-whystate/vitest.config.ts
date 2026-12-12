// Plain `vitest` finds this file; `ng test` never loads it, because the `test`
// target's `runnerConfig` names `vitest-base.config.ts`. Running Vitest directly
// skips the Angular compiler and fails on decorators, so stop with the fix.
throw new Error(
  'Run ngx-whystate tests with `pnpm test` (`ng test`), not `vitest` directly. ' +
    'To run one spec file or one test, see docs/agents/testing.md.',
);
