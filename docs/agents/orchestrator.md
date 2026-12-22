# Orchestrator

How `ready-for-agent` tickets get built, reviewed and merged without a person. [ADR 0026](../adr/0026-autonomous-agent-flow.md) explains why it works this way.

Status: built, not yet run. The first run is at the end.

## Pieces

| Piece | Where | What it does |
| --- | --- | --- |
| Orchestrator | `.sandcastle/main.mts` and `.sandcastle/lib/`, run on the WSL or macOS host | Picks tickets, runs executors, writes to GitHub, merges |
| Prompts | `.sandcastle/prompts/*.md` | The text of each turn. `rules.md` holds the rules for working unattended, shared by `implement.md` and `resume.md` |
| Executor | Claude Code in a native sandbox, one per ticket: `bwrap()` on WSL, `seatbelt()` on macOS | Implements, writes the retro and writes the PR text |
| Skills | `.claude/skills/`, copied from `mattpocock-skills@1.3.1` (see `VENDORED.md`) | `implement`, `retro`, `tdd`, `code-review`, `writing-for-agents`, `pr`, `codebase-design` |
| State | GitHub, plus `.sandcastle/` (gitignored) | GitHub holds assignees, PRs and labels. `.sandcastle/` holds session ids and logs |

## Host setup (WSL Ubuntu)

Run `scripts/setup-wsl-host.sh` inside WSL. It does all of the following and ends by running `pnpm sandcastle:check`.


- The repo lives at `~/repos/whystate`, not under `/mnt/c`.
- Tools: `bubblewrap` (apt), Node 24 (NodeSource apt, so it sits in `/usr/bin` where the sandbox sees it), pnpm (corepack), Claude Code (native installer) and `gh`, logged in. The orchestrator needs `gh`. The sandbox does not.
- `/etc/wsl.conf` has `[interop] appendWindowsPath=false`. `pnpm sandcastle:check` tries to start a Windows `.exe` from inside the sandbox. If that works, run the agents in their own WSL distro with interop off.
- `.sandcastle/.env` holds `CLAUDE_CODE_OAUTH_TOKEN`, made with `claude setup-token`, and no `GH_TOKEN`. The token never goes on a command line, where `ps` would print it (#102): `sandboxProvider()` in `.sandcastle/lib/sandbox.mts` passes it through a mode-0600 file instead, relying on Sandcastle internals. Its test is the Orchestrator seam in `docs/agents/testing.md`. When upgrading Sandcastle, also rerun `pnpm sandcastle:check` on the host.
- The sandbox mounts the host pnpm store and corepack cache read-write and the Playwright browser cache (`~/.cache/ms-playwright`) read-only. `onSandboxReady` runs `pnpm install --frozen-lockfile`. The sandbox sets `NO_COLOR=1`, so check and test output carries no ANSI codes.

## Host setup (macOS)

`sandboxProvider()` picks Sandcastle's `seatbelt()` on macOS: it runs `/usr/bin/sandbox-exec` with a deny-by-default profile, so there is nothing to install for the sandbox itself. It needs macOS 14 or later, and the orchestrator must not run inside another Seatbelt sandbox (such as a sandboxed Claude Code session): macOS refuses to nest them, and `seatbelt()` throws `NativeSandboxUnavailableError`.

- Tools: Node 24, pnpm, Claude Code and `gh`, logged in, all on `PATH`. The sandbox sees each `PATH` dir read-only and nothing else of your home: not `~/.ssh`, not `~/.config/gh`, and not the Keychain, so a `gh` login stored there stays on the host.
- `.sandcastle/.env` as on WSL: `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, no `GH_TOKEN`.
- Playwright's browsers in its macOS cache, `~/Library/Caches/ms-playwright`: `pnpm --filter @whystate/demo exec playwright install chromium`. The sandbox mounts it read-only and allows the Mach services headless Chromium registers (`org.chromium.*`).
- Run `pnpm sandcastle:check`. On macOS it skips the WSL interop check. Seatbelt has no PID namespace, so the host's process list covers every sandboxed process, and the check reads only that one.

Seatbelt shares the host's network, `localhost` included, as bwrap does. It can't signal host processes, but it can't fully hide them either.

## The loop

Run `pnpm orchestrate`, with `--cap <n>` to change the 3-executor limit and `--only 2,5` to restrict it to some tickets. The orchestrator checks every 60 s. It stops when no ticket is workable and none is in flight, and prints what merged, what was handed to a person, and which retro and follow-up issues were filed.

**Workable ticket:** open, labelled `ready-for-agent`, with no open native `blocked_by`, no assignee and no sub-issues. The orchestrator claims one by assigning it. At most 3 executors run at once.
The orchestrator does not check whether two tickets edit the same code. Triage adds a `blocked_by` link between overlapping tickets instead (see "Before applying `ready-for-agent`" in `triage-labels.md`).

**Per ticket**, on branch `agent/issue-<n>`, in one Claude Code session:

1. **Context.** Write `issue.md`, `spec.md` (the parent) and `blockers.md` into `.sandcastle/context/` in the worktree. A new branch starts from `origin/main`; an existing `agent/issue-<n>` branch is reused with its commits, recreated from `origin` if only the remote has it.
2. **Implement, or resume.** On a branch with no commits ahead of `origin/main`, the prompt is `/implement`, then a step to check each "Current behavior" bullet of the ticket against `origin/main` before planning, since other work may have landed since triage, then the rules for working unattended (below). The `implement` skill commits the work before `code-review`, which only sees committed changes, and commits the review's fixes as a follow-up. Every commit message except a merge commit's ends with the line `Co-Authored-By: Claude <noreply@anthropic.com>`: the PR is squash-merged, and the squash commit carries the trailer to `main`. `.sandcastle/prompts/rules.md` sets that trailer, and it overrides any attribution line the harness shows.
   A branch that is already ahead has work from an earlier attempt, so it is resumed, never reset:
   - **Update.** On the host, the orchestrator fetches and runs `git merge origin/main` on the branch. If the merge is clean, it runs `pnpm install --frozen-lockfile` in the worktree. If it conflicts, it runs `git merge --abort` and records the conflicting files. If the worktree has uncommitted changes, it doesn't merge, and says so.
   - **`rerun.md`.** It writes `.sandcastle/context/rerun.md` with four parts: why the ticket is running again (the orchestrator restarted, or the ticket was handed off or blocked and then re-queued, with the ticket's comments since the handoff); the commits already on the branch (`git log origin/main..<branch>`, with bodies); the merge result (clean, or the conflicting files); and any open PR, with a failing CI excerpt.
   - **Resume prompt** (`resume.md`), instead of `/implement`: read `rerun.md`, merge `origin/main` yourself if it lists conflicts, finish only what is still open, run `pnpm check`, commit, then run `code-review` against the current `origin/main` and commit its fixes. It always reviews again, even if the branch looks done. The resume turn doesn't count as a fix attempt.
   - **Follow-ups.** An executor that finds a real problem outside its ticket, such as a bug that predates it, doesn't fix it: it prints `<followup>{"title", "body"}</followup>`, one per problem, and records it under `Assumptions:` too. After each implement, resume, merge and fix turn, the orchestrator reads every `<followup>` tag in the output and files each as an issue labelled `needs-triage`, whose body starts with `Found while working on #<n>` and the PR, if there is one. It files at most 3 per ticket and logs the rest. A malformed tag, or a filing that fails, is logged and skipped and never fails the ticket. Filed follow-ups are recorded in `state.json`, and one whose title was already filed for the ticket isn't filed again, so a restart doesn't duplicate them. The run summary lists them under "Follow-up issues".
3. **Retro.** Continue the session with `/retro`. It outputs `<retro>` JSON, which the orchestrator files as an issue labelled `needs-triage` and `retro`, linking the ticket and any PR or blocked question. This step runs on every outcome, failures included. A finished run may instead output `<retro>{"findings": false}</retro>`. Then nothing is filed, and the run summary lists the ticket under "No-finding retros". A blocked or failed run always files a retro.
4. **PR text.** First, the orchestrator updates the branch from `origin/main` again, the same way. If the merge conflicts, the session merges it in a `merge.md` turn, which isn't a fix attempt; if the branch still doesn't contain `origin/main` after that, the ticket goes to a human. If the merge brought in new commits, the session runs `pnpm check` again before the PR text. Then, using the `pr` skill, it outputs `<pr>{title, body}</pr>`, with an `## Assumptions` section built from the `Assumptions:` sections in `git log origin/main..HEAD`. The orchestrator pushes the branch and opens the PR with `Closes #<n>`, the retro issue link and the `agent` label. If the branch already has an open PR, from an earlier attempt, it only pushes to it.
5. **Fixes.** If a PR is failing CI or conflicting, continue the session with the failing log or a request to merge `origin/main` (`merge.md`). CI fixes and merges share a limit of 2 attempts. A PR that is only behind `main` (branch protection merges only up-to-date branches) is updated by the orchestrator itself, the same way as before the PR, with no session turn and no attempt used. CI then runs again on the new head. If that merge conflicts, the session gets the `merge.md` request as a fix attempt.
6. **Merge.** Squash-merge when the `ci` check is green and the PR is mergeable. A check is green only if it succeeded, was skipped or is neutral; one that finished any other way, including with a value `checksVerdict` in `.sandcastle/lib/github.mts` doesn't know, counts as failed. A completed check that reports no conclusion yet is still pending. One merge at a time, oldest first. A PR with no checks is never merged.
7. **Retro follow-up.** If step 5 ran, one more turn in the session posts what went wrong after the PR as a comment on the retro issue. If the retro had no findings, the follow-up is filed as a retro issue of its own.

**Merge, never rebase.** No orchestrator path rebases or force-pushes an agent branch. Branches take in `main` by merge commits and are pushed without force; every PR is squash-merged, so `main`'s history doesn't see the merges.

**Rules for working unattended (`rules.md`, in the implement and resume prompts):** no person will answer. When something is unclear, make the most reasonable call consistent with the ADRs and `GLOSSARY.md`, and record it in an `Assumptions:` section in the body of the commit that acts on it. Assumptions live in git, not in the session's memory, so a later session on the branch and the PR turn can read them. `code-review`'s Spec brief reports open choices in the diff with no matching `Assumptions:` line. A real problem found outside the ticket's scope isn't fixed: it goes in a `<followup>` tag, which the orchestrator files as an issue (step 2), and under `Assumptions:`. When truly blocked, for example the ticket contradicts an ADR or information is missing, output `<blocked>{question}</blocked>` and stop. `code-review` uses `.sandcastle/context/issue.md` as the spec and `origin/main` as the fixed point, and sees only committed work. `main` in a ticket means `origin/main`: the local `main` branch is shared with the host checkout, which the orchestrator never updates, so it is out of date. Skills under `.claude/skills/` may be edited only as local additions listed in `VENDORED.md`. Agents never push tags or publish to npm: only the maintainer releases, by pushing a `v*` tag and approving the staged packages with two-factor auth ([`docs/releasing.md`](../releasing.md)). npm accepts a stage only from the `release` workflow (trusted publishing), so there is no npm token to read.

## When things go wrong

| Event | What the orchestrator does |
| --- | --- |
| `<blocked>` | Comments the question on the ticket, swaps `ready-for-agent` for `needs-info`, unassigns it, opens no PR, keeps the branch |
| 2 failed attempts, or a turn over 60 min or idle 15 min | Swaps `ready-for-agent` for `ready-for-human`, comments with the PR link, unassigns it, leaves the PR and the branch open |
| Blocked or handed-off ticket put back to `ready-for-agent` | Claims it as new, but its branch still has the earlier commits: it resumes them (step 2), with the ticket's comments since the handoff in `rerun.md`. An open PR from the earlier run gets the new commits |
| Claude usage limit | Starts nothing new until the limit resets, then continues the interrupted sessions. Not counted as an attempt |
| Orchestrator restart | Claimed ticket with a PR: watches it again. Without a PR: continues the session if its id is known. Otherwise it unassigns the ticket; when claimed again, a new session resumes the commits already on its branch (step 2) instead of starting over |

## GitHub setup

- Labels: `retro` and `agent`, alongside the triage labels in `triage-labels.md`.
- Branch protection on `main` requires the `ci` check to pass on an up-to-date branch, for admins too, and blocks force-pushes. The orchestrator also checks before merging: it merges only PRs with at least one check, all green.

## Local state

`.sandcastle/state.json` holds each ticket's phase, session id, fix attempts, retro issue, filed follow-ups and PR, so a restart picks up where it stopped. `.sandcastle/logs/issue-<n>/` holds one log per turn. Both are gitignored. To look inside a session yourself, `claude --resume <session id>` from the ticket's worktree.

A finished ticket's worktree stays in `.sandcastle/worktrees/` until no ticket is in flight. A sandbox's bwrap mounts are fixed when it is created and include every other worktree's `.git/worktrees/<name>` dir. Removing one while another sandbox is open makes that sandbox's next turn fail with `bwrap: Can't find source path`. Seatbelt doesn't fail this way, but the orchestrator parks sandboxes the same way on both.

**How Sandcastle picks a ticket's branch** (`@ai-hero/sandcastle` 0.19.0). `createSandbox` is given `branch: agent/issue-<n>` and `baseBranch: origin/main`, and runs `git worktree add <path> <branch>`:

- A local branch of that name is checked out as it is.
- With no local branch, git creates one tracking `origin/<branch>`, but only if the host has already fetched that ref. Sandcastle doesn't fetch it.
- If the branch exists nowhere, Sandcastle creates it from `baseBranch` (`HEAD` if unset).
- A worktree it reuses (one already in `.sandcastle/worktrees/` on that branch) is fast-forwarded from `origin/<branch>`. It is used as it is if it has uncommitted changes, its HEAD isn't on the branch, the fetch fails or the branch has diverged.

So a branch that exists only on `origin`, because an earlier run pushed it and its worktree and local branch were since removed, would start fresh from `origin/main` and couldn't be pushed without force. `restoreBranchFromOrigin` in `main.mts` fetches it and creates the local branch first, which is why it stays. Check this again when upgrading Sandcastle.

## First run

1. In WSL: `bash scripts/setup-wsl-host.sh`. On macOS: the steps in "Host setup (macOS)". Fix any FAIL line from the sandbox check.
2. `pnpm orchestrate --cap 1 --only 2`. #2 adds the `ci` workflow, so its own PR is the first one CI checks.
3. Read the retro issue it files before letting more tickets run.
