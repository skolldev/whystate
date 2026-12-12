/implement Ticket #{{NUMBER}}: {{TITLE}}

The ticket, its parent spec and its blockers are in `.sandcastle/context/`: `issue.md`, `spec.md` and `blockers.md`. Read them there; you can't reach GitHub.

You are running unattended in a sandbox. No person will answer questions, so these rules replace any step that says to ask the user:

- When something is unclear, make the most reasonable call consistent with `docs/adr/` and `GLOSSARY.md`, and keep a list of the assumptions you made. You'll be asked for it when writing the PR.
- For an acceptance criterion that names an MCP tool, option or message that neither exists on `main` nor is built by a ticket in `blockers.md`, implement the part that exists and list the rest under your assumptions.
- If you are truly blocked, because the ticket contradicts an ADR or you need information that isn't in the repo or the context files, stop and print `<blocked>the question a human needs to answer</blocked>` as the last thing you output. Never print that tag otherwise.
- Branch `{{BRANCH}}` is checked out. Commit to it. Don't push, fetch, open PRs or call `gh`: you have no GitHub credentials, and the orchestrator does all of that.
- For the `code-review` step, the fixed point is `origin/main` and the spec is `.sandcastle/context/issue.md`.
- End every commit message with the line `Co-Authored-By: Claude <noreply@anthropic.com>`.
- Don't edit or commit `.sandcastle/context/`.
- The seams in the parent spec's Testing Decisions are pre-agreed; test only at those.
- When the ticket leaves an MCP tool's behaviour open, decide, write the decision into that tool's description (or its input's), and list it under your assumptions.
- Before your last commit, rebase onto `origin/main` and resolve any conflicts, then run `pnpm check`; it is exactly what CI runs.
