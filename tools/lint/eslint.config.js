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
  {
    // An entry id passed to a tool as a number literal breaks when a new kind of
    // entry shifts the ids after it. `docs/agents/testing.md` says to take it
    // from an entry the test matched; this moves that rule from review to lint.
    // `since: 0` is the start of the log, not an entry id, so it is allowed.
    files: ['**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...['Literal.value[value=type(number)]', "UnaryExpression.value[operator=/^[-+]$/] > Literal.argument[value=type(number)]"].map((literal) => ({
          // The callee is an agent (`seam.agent`, `agent`, `firstAgent`), so `fn.call(this, { id: 1 })` is left alone.
          selector: `CallExpression[callee.property.name=/^(call|callError)$/]:matches([callee.object.name=/agent$/i], [callee.object.property.name=/agent$/i]) > ObjectExpression > Property:matches([key.name=/^(at|from|to|since|id)$/], [key.value=/^(at|from|to|since|id)$/]):not(:matches([key.name='since'], [key.value='since'])[value.value=0]) > ${literal}`,
          message:
            'Take an entry id passed to a tool from an entry the test matched, never a number literal (docs/agents/testing.md). For an id no entry has, compute it from one, or disable this line with a comment saying why.',
        })),
      ],
    },
  },
);
