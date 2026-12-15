# 31. Code carries no comments

Status: accepted (2026-12-15)

## Decision
- TypeScript and JavaScript files carry no comments. The ESLint rule `whystate/no-comments` (`tools/lint/no-comments.ts`) fails on each one.
- What a comment would have said goes where it can be checked or found:
  - what the code does: a name, a type or a test;
  - why it is done this way: an ADR, which names the function or file it is about;
  - a workaround, a gap or a "for now": a GitHub issue.
- Comments a tool reads stay: ESLint and TypeScript directives, triple-slash references, `@__PURE__` and `@vite-ignore`. A directive that needs a reason gives it after `--`.
- **The ratchet:** comments that are still there are counted per file in `eslint-suppressions.json`. `pnpm lint` fails when a file has more than its count, and also when it has fewer, until `pnpm exec eslint . --prune-suppressions` lowers the count. A count never goes up.
- **What is left** is the JSDoc of `ngx-whystate`'s public API: `withWhyState`, `provideWhyState`, `causedBy` and their options. It ships in the package's types, where an app's developer reads it in the editor, so it is documentation of the product rather than a note about the code.
- `no-empty` allows an empty `catch`, since a comment used to be the way to mark one as meant.
- The rule doesn't reach YAML, shell or JSON. The workflow files lost their comments in the same change, but nothing stops new ones. `scripts/setup-wsl-host.sh` keeps its comments: most of it is a generated library that says not to edit it.
- `/delete-comment` repeats the process that removed the first batch.

## Why
- Most of the 893 comments repeated the code below them. An agent pays for each one whenever it reads the file.
- A comment that explains a workaround makes the workaround look accepted, and the next agent copies it. The workarounds explained this way became eleven issues (#250 to #260), and two of them were bugs (#250, #251).
- Nothing fails when a comment goes stale. A name, a type, a test or an issue is either checked or closed.

## Considered
- **Allowing comments that say why.** Rejected: an author always believes the comment says why, so the rule would be a judgement call in every review, and the orchestrator merges on green CI.
- **Deleting only some comments and leaving the rest to the ratchet.** The ratchet allows it, but nearly all of them fell into a category with a clear action.
