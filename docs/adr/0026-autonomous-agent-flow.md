# 26. Autonomous agent flow

Status: accepted (2026-12-12)

## Decision
`ready-for-agent` tickets are built by unattended Claude Code executors. A deterministic orchestrator picks the tickets, runs the executors in sandboxes, files their retros and merges their PRs when CI passes. `docs/agents/orchestrator.md` describes how it works.

- **Orchestrator:** a TypeScript loop in `.sandcastle/main.mts` on [Sandcastle](https://github.com/mattpocock/sandcastle)'s `blank` template. No LLM picks tickets or merges.
- **Sandbox:** Sandcastle's `bwrap()` in WSL Ubuntu, with the repo at `~/repos/whystate`. Windows paths are kept off `PATH`. If a sandboxed process can start Windows programs, the agents get their own WSL distro with interop off. On macOS, Sandcastle's `seatbelt()` plays the same part, with the host's own tools, and `sandboxProvider()` picks it by platform.
- **Executors:** Claude Code on Opus, logged in with the Claude subscription. One session per ticket, continued phase by phase: implement, then retro, then PR text, then any fixes.
- **Skills:** copied from `mattpocock-skills@1.3.1` into `.claude/skills/` word for word, because the sandbox can't see host plugins. Changes for unattended use go in the orchestrator's prompts.
- **GitHub access:** only the orchestrator writes to GitHub. The sandbox gets no token, and executors return the retro and PR text as structured output.
- **Merging:** squash-merge when the `ci` check passes, one PR at a time. A PR with no checks is never merged. A red `main` stops new tickets.
- **People stay in charge of:** retro issues (`needs-triage`), tickets that fail twice (`ready-for-human`), blocked tickets (`needs-info`) and a red `main`.

## Why
- Picking tickets, polling CI and merging are mechanical, so code does them more cheaply and reliably than an agent.
- `implement` and `retro` can't be called by the model, only typed as a prompt, so the orchestrator sends them as each session's prompt.
- `retro` reviews the session it runs in, so it has to continue the implementing session rather than start a new one.
- Without a token, a misbehaving agent can't push, merge or edit issues.
- Retro issues change the agents' own environment, so a person reviews them before they become tickets.

## Considered
- **Docker:** runs from the Windows checkout, but needs an image kept in step with the toolchain. Bubblewrap uses the host's tools directly.
- **Sandcastle's `parallel-planner-with-review` template:** it uses an LLM to work out which tickets are blocked, merges branches locally and gives agents a GitHub token. We use GitHub's native dependencies, PRs and CI instead.
- **Ralph loops (fresh context on each iteration):** they would split the session that retro and the fix turns rely on.
