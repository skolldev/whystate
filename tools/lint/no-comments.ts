import type { Rule } from 'eslint';

const DIRECTIVE = /^\s*(?:eslint-(?:disable|enable)\b|@ts-(?:expect-error|ignore|nocheck|check)\b|\/\s*<(?:reference|amd-module)\b|[@#]__(?:PURE|NO_SIDE_EFFECTS)__|@vite-ignore\b)/;

export function isDirective(comment: { value: string }): boolean {
  return DIRECTIVE.test(comment.value);
}

export const noComments: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Ban code comments, apart from the ones a tool reads' },
    schema: [],
    messages: {
      comment:
        'Code carries no comments (ADR 31). Say it with a name, a type or a test; record a decision in an ADR; file an issue for a workaround. Do not raise the count in eslint-suppressions.json.',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if ((comment.type as string) === 'Shebang' || isDirective(comment) || !comment.loc) continue;
          context.report({ loc: comment.loc, messageId: 'comment' });
        }
      },
    };
  },
};
