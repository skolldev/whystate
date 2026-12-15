---
name: delete-comment
description: "Delete code comments, moving what they knew into ADRs and issues."
argument-hint: "[path...]"
disable-model-invocation: true
---

Delete the comments in the paths the user gave, or in the whole repo if they gave none. Code here carries no comments ([ADR 31](../../../docs/adr/0031-code-carries-no-comments.md)); this is how the ones that exist go, without losing what they know.

## 1. List

```sh
node tools/lint/comments.ts list <path...>
```

It prints each comment with the code below it, and leaves out directives. Add `--json` for a list to work from. Read YAML, shell and JSON files in scope yourself: the tool covers only TypeScript and JavaScript.

## 2. Categorise

Give every comment exactly one category. Read the code a comment is about before you decide; the comment is a claim, and the code is the evidence.

| Category | The comment… | Action |
| --- | --- | --- |
| **Tautology** | says what the code, its names, its types or its tests already show | delete |
| **Stale** | describes code, versions or callers that are gone | delete |
| **Excuse** | makes a workaround acceptable: reaching into internals, "keep in step with", a fixed wait, an untested gap, support for something that can no longer happen | delete, and file an issue |
| **Decision Record** | gives a reason the code can't show, and a person changing the code would get it wrong without it | delete, and record it in an ADR |

Two cases are easy to get wrong:

- An Excuse reads like a Decision Record, because it gives a reason. Ask whether you would choose the same code today. If you would rather fix it, it is an Excuse.
- A comment that mixes categories is split: the reason goes to an ADR and the rest is deleted.

Public API JSDoc in `packages/ngx-whystate/src` ships to users and stays, unless the user says otherwise.

Done when the number categorised equals the number listed.

## 3. Excuses become issues

Check that the excuse is true: run the case it warns about, or trace the history it cites. A comment that hides a bug makes a `bug` issue with steps to reproduce.

Search open issues first (`gh issue list --search`), then file one issue per workaround, not per comment, following `docs/agents/issue-tracker.md`. Label it `needs-triage`. Quote the comment, link the code at a commit, and suggest a fix.

Done when every Excuse has an issue number.

## 4. Decisions become ADRs

Search `docs/adr/` and `docs/agents/` for each one. If it is already there, the comment is a copy and is only deleted. If not, add it to a new ADR with the others of its area. `CODING_STANDARDS.md` limits edits to an existing ADR to five forms, and a new detail isn't one of them.

Name the function or file in the ADR, since that is what someone will search for once the comment is gone.

Done when every Decision Record names the document that holds it.

## 5. Delete

```sh
node tools/lint/comments.ts delete <file>            # all of a file's comments
node tools/lint/comments.ts delete <file>:<line> ...  # single comments, by the line they start on
```

Pass all the lines of a file in one call, since deleting moves the ones below. The tool refuses a change that would alter the code. Then fix documents that pointed at a comment: `grep -rn comment docs CODING_STANDARDS.md CLAUDE.md .sandcastle/prompts`.

## 6. Tighten the ratchet

```sh
pnpm exec eslint . --prune-suppressions
```

This lowers the counts in `eslint-suppressions.json` to what is left. Check in the diff that no count went up, then run `pnpm check`.

## 7. Report

Tell the user, in this order: the count in each category, the issues filed, the ADRs written, the comments left and why, and the lines deleted (`git diff --shortstat`).
