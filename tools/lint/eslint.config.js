import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '**/dist/',
      '**/node_modules/',
      '**/.angular/',
      '.claude/',
      // Fixtures that break a rule on purpose, for the tools/lint scripts to fail on.
      'tools/lint/fixtures/',
      // The orchestrator's sources are linted; its gitignored runtime files are not.
      '.sandcastle/worktrees/',
      '.sandcastle/context/',
      '.sandcastle/logs/',
      '.sandcastle/patches/',
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
