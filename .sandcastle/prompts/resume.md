Ticket #{{NUMBER}}: {{TITLE}}

This ticket is running again, and branch `{{BRANCH}}` already has commits from an earlier attempt. Read `.sandcastle/context/rerun.md` first: it says why the ticket is running again, lists the commits already on the branch with their `Assumptions:`, gives the result of merging `origin/main` into the branch, and names any open PR and its failing CI. The ticket, its parent spec and its blockers are next to it: `issue.md`, `spec.md` and `blockers.md`. Read them there; you can't reach GitHub.

Then:

1. If `rerun.md` lists merge conflicts, run `git merge origin/main` yourself, resolve the conflicts so both sides' intent survives, commit the merge, and if `pnpm-lock.yaml` conflicted, run `pnpm install --lockfile-only` and commit the lockfile it writes (CI fails on a hand-merged one). Then run `pnpm install --frozen-lockfile` so dependencies added on `main` are installed. Never rebase.
2. Compare the branch (`git diff origin/main...HEAD`) with the ticket, and finish only what is still open. Don't rebuild work that is already there, and keep the earlier commits' assumptions unless the ticket or a comment in `rerun.md` overrides them. Use the `tdd` skill for new behaviour.
3. Run `pnpm check` until it passes.
4. Commit your changes: `code-review` sees only committed work.
5. Run the `code-review` skill against the current `origin/main`, and fix what it finds. Always review again, even if the branch looks done: the earlier attempt may have been reviewed against older code or standards. Commit the fixes as a follow-up commit.

{{RULES}}
