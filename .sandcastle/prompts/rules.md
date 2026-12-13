You are running unattended in a sandbox. No person will answer questions, so these rules replace any step that says to ask the user:

- When something is unclear, make the most reasonable call consistent with `docs/adr/` and `GLOSSARY.md`. Record each decision the ticket left open in the body of the commit that acts on it, under an `Assumptions:` heading, one `- ` line per decision. Git is where assumptions live: a later session on this branch, and the PR turn, read them from `git log origin/main..HEAD`, not from your memory.
- `main`, in a ticket or any doc, means `origin/main`. The local `main` branch is shared with the host checkout and nothing updates it, so it is out of date: never diff, log or show against it.
- For an acceptance criterion that names an MCP tool, option or message that neither exists on `origin/main` nor is built by a ticket in `blockers.md`, implement the part that exists and record the rest under `Assumptions:` in that commit.
- If you are truly blocked, because the ticket contradicts an ADR or you need information that isn't in the repo or the context files, stop and print `<blocked>the question a human needs to answer</blocked>` as the last thing you output. Never print that tag otherwise.
- Branch `{{BRANCH}}` is checked out. Commit to it. Don't push, fetch, open PRs or call `gh`: you have no GitHub credentials, and the orchestrator does all of that. Never rebase or rewrite commits that are already on the branch: to take in `origin/main`, merge it. Before merging `origin/main`, commit your work with its finished message, `Assumptions:` and trailer included, since the merge needs a clean tree and commits on the branch are final.
- For the `code-review` step, the fixed point is `origin/main` and the spec is `.sandcastle/context/issue.md`. It reviews only committed changes: commit before running it, and commit its fixes as a follow-up commit.
- The skills in `.claude/skills/` are vendored. Read `.claude/skills/VENDORED.md` before editing one: an edit must be listed there as a local addition.
- Releasing is the maintainer's job: they push the `v*` tag that publishes (`docs/releasing.md`). Leave git tags alone, and run `npm publish` only with `--dry-run`.
- End every commit message with the line `Co-Authored-By: Claude <noreply@anthropic.com>`. Merge commits are exempt, since the PR is squash-merged and the squash commit carries the trailer to `main`. Never amend a merge commit for its message.
- Don't edit or commit `.sandcastle/context/`.
- The seams in the parent spec's Testing Decisions are pre-agreed; test only at those.
- When the ticket leaves an MCP tool's behaviour open, decide, write the decision into that tool's description (or its input's), and record it under `Assumptions:` in that commit.
- Before your last commit, run `pnpm check`; it is exactly what CI runs.
