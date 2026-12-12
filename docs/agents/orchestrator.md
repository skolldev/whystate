# Orchestrator

How `ready-for-agent` tickets get built, reviewed and merged without a person. [ADR 0026](../adr/0026-autonomous-agent-flow.md) explains why it works this way.

Status: built, not yet run. The first run is at the end.

## Pieces

| Piece | Where | What it does |
| --- | --- | --- |
| Orchestrator | `.sandcastle/main.mts` and `.sandcastle/lib/`, run on the WSL host | Picks tickets, runs executors, writes to GitHub, merges |
| Prompts | `.sandcastle/prompts/*.md` | The text of each turn, including the rules for working unattended |
| Executor | Claude Code in a `bwrap()` sandbox, one per ticket | Implements, writes the retro and writes the PR text |
| Skills | `.claude/skills/`, copied from `mattpocock-skills@1.3.1` (see `VENDORED.md`) | `implement`, `retro`, `tdd`, `code-review`, `writing-for-agents`, `pr`, `codebase-design` |
| State | GitHub, plus `.sandcastle/` (gitignored) | GitHub holds assignees, PRs and labels. `.sandcastle/` holds session ids and logs |

## Host setup (WSL Ubuntu)

Run `scripts/setup-wsl-host.sh` inside WSL. It does all of the following and ends by running `pnpm sandcastle:check`.


- The repo lives at `~/repos/whystate`, not under `/mnt/c`.
- Tools: `bubblewrap` (apt), Node 24 (NodeSource apt, so it sits in `/usr/bin` where the sandbox sees it), pnpm (corepack), Claude Code (native installer) and `gh`, logged in. The orchestrator needs `gh`. The sandbox does not.
- `/etc/wsl.conf` has `[interop] appendWindowsPath=false`. `pnpm sandcastle:check` tries to start a Windows `.exe` from inside the sandbox. If that works, run the agents in their own WSL distro with interop off.
- `.sandcastle/.env` holds `CLAUDE_CODE_OAUTH_TOKEN`, made with `claude setup-token`, and no `GH_TOKEN`.
- The sandbox mounts the host pnpm store and corepack cache read-write and `~/.cache/ms-playwright` read-only. `onSandboxReady` runs `pnpm install --frozen-lockfile`.

## The loop

Run `pnpm orchestrate`, with `--cap <n>` to change the 3-executor limit and `--only 2,5` to restrict it to some tickets. The orchestrator checks every 60 s. It stops when no ticket is workable and none is in flight, and prints what merged, what was handed to a person and which retro issues were filed.

**Workable ticket:** open, labelled `ready-for-agent`, with no open native `blocked_by`, no assignee and no sub-issues. The orchestrator claims one by assigning it. At most 3 executors run at once.
The orchestrator does not check whether two tickets edit the same code. Triage adds a `blocked_by` link between overlapping tickets instead (see "Before applying `ready-for-agent`" in `triage-labels.md`).

**Per ticket**, on branch `agent/issue-<n>`, in one Claude Code session:

1. **Context.** Write `issue.md`, `spec.md` (the parent) and `blockers.md` into `.sandcastle/context/` in the worktree.
2. **Implement.** Prompt: `/implement`, followed by the rules for working unattended (below). Commits get a `Co-Authored-By: Claude` trailer.
3. **Retro.** Continue the session with `/retro`. It outputs `<retro>` JSON, which the orchestrator files as an issue labelled `needs-triage` and `retro`, linking the ticket and any PR or blocked question. This step runs on every outcome, failures included. A finished run may instead output `<retro>{"findings": false}</retro>`. Then nothing is filed, and the run summary lists the ticket under "No-finding retros". A blocked or failed run always files a retro.
4. **PR text.** Continue the session. Using the `pr` skill, it outputs `<pr>{title, body}</pr>`. The orchestrator pushes the branch and opens the PR with `Closes #<n>`, the retro issue link and the `agent` label.
5. **Fixes.** If a PR is failing CI or conflicting, continue the session with the failing log or a request to rebase. It pushes with `--force-with-lease`. CI fixes and rebases share a limit of 2 attempts. A PR that is only behind `main` (branch protection merges only up-to-date branches) is rebased by the orchestrator itself, with no session turn and no attempt used. CI then runs again on the new head. If that rebase hits conflicts, it is aborted and the session gets the rebase request.
6. **Merge.** Squash-merge when the `ci` check is green and the PR is mergeable. One merge at a time, oldest first. A PR with no checks is never merged.
7. **Retro follow-up.** If step 5 ran, one more turn in the session posts what went wrong after the PR as a comment on the retro issue. If the retro had no findings, the follow-up is filed as a retro issue of its own.

**Rules for working unattended (in the implement prompt):** no person will answer. When something is unclear, make the most reasonable call consistent with the ADRs and `GLOSSARY.md`, and list the assumptions for the PR body. When truly blocked, for example the ticket contradicts an ADR or information is missing, output `<blocked>{question}</blocked>` and stop. `code-review` uses `.sandcastle/context/issue.md` as the spec and `origin/main` as the fixed point.

## When things go wrong

| Event | What the orchestrator does |
| --- | --- |
| `<blocked>` | Comments the question on the ticket, swaps `ready-for-agent` for `needs-info`, unassigns it, opens no PR |
| 2 failed attempts, or a turn over 60 min or idle 15 min | Swaps `ready-for-agent` for `ready-for-human`, comments with the PR link, unassigns it, leaves the PR open |
| Claude usage limit | Starts nothing new until the limit resets, then continues the interrupted sessions. Not counted as an attempt |
| `main` CI red after a merge | Starts no new tickets, lets in-flight tickets finish, files a `needs-triage` issue linking the latest merged PRs |
| Orchestrator restart | Claimed ticket with a PR: watches it again. Without a PR: continues the session if its id is known, otherwise unassigns the ticket and starts over |

## GitHub setup

- Labels: `retro` and `agent`, alongside the triage labels in `triage-labels.md`.
- Branch protection on `main` requires the `ci` check to pass on an up-to-date branch, for admins too, and blocks force-pushes. The orchestrator also checks before merging: it merges only PRs with at least one check, all green.

## Local state

`.sandcastle/state.json` holds each ticket's phase, session id, fix attempts, retro issue and PR, so a restart picks up where it stopped. `.sandcastle/logs/issue-<n>/` holds one log per turn. Both are gitignored. To look inside a session yourself, `claude --resume <session id>` from the ticket's worktree.

A finished ticket's worktree stays in `.sandcastle/worktrees/` until no ticket is in flight. A sandbox's bwrap mounts are fixed when it is created and include every other worktree's `.git/worktrees/<name>` dir. Removing one while another sandbox is open makes that sandbox's next turn fail with `bwrap: Can't find source path`.

## First run

1. In WSL: `bash scripts/setup-wsl-host.sh`. Fix any FAIL line from the sandbox check.
2. `pnpm orchestrate --cap 1 --only 2`. #2 adds the `ci` workflow, so its own PR is the first one CI checks.
3. Read the retro issue it files before letting more tickets run.
