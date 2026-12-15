import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import { noComments } from './no-comments.ts';

export default defineConfig(
  {
    ignores: [
      '**/dist/',
      '**/node_modules/',
      '**/.angular/',
      '.claude/',
      'tools/lint/fixtures/',
      'fixtures/',
      '.sandcastle/worktrees/',
      '.sandcastle/context/',
      '.sandcastle/logs/',
      '.sandcastle/patches/',
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    plugins: { whystate: { rules: { 'no-comments': noComments } } },
    rules: {
      'whystate/no-comments': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...['Literal.value[value=type(number)]', "UnaryExpression.value[operator=/^[-+]$/] > Literal.argument[value=type(number)]"].map((literal) => ({
          selector: `CallExpression[callee.property.name=/^(call|callError)$/]:matches([callee.object.name=/agent$/i], [callee.object.property.name=/agent$/i]) > ObjectExpression > Property:matches([key.name=/^(at|from|to|since|id)$/], [key.value=/^(at|from|to|since|id)$/]):not(:matches([key.name='since'], [key.value='since'])[value.value=0]) > ${literal}`,
          message:
            'Take an entry id passed to a tool from an entry the test matched, never a number literal (docs/agents/testing.md). For an id no entry has, compute it from one, or disable this line and give the reason after `--`.',
        })),
      ],
    },
  },
);
