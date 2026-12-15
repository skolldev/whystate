# 37. Sandbox and orchestrator details

Status: accepted (2026-12-15)

Decisions about `.sandcastle/` that stood in code comments until ADR 31. ADR 26 covers the flow and `docs/agents/orchestrator.md` how to run it.

## Secrets (`lib/sandbox.mts`)
- `bwrap()` turns every `env` entry into `--setenv KEY VALUE` on its own command line, and the sandbox's PID 1 keeps that argv. Any `ps` would print the OAuth token into logs, transcripts and PRs (#102). So each sandbox gets a mode-0600 file that every command sources first, and only the file's path is in an argv.
- This keeps the token out of process lists, not away from the agent: `claude` needs it in its environment, where any process of the same user can read it.
- `seatbelt()` passes `env` through the process environment, but uses the same file, so that both work the same way.
- The files live in one mode-0700 directory per orchestrator process. A crash can leave them behind.
- An error about a secret names its key, never its value. A bad key is refused up front, because `sh` would print the value in a "not found" error on every command.

## Differences between the sandboxes
- zsh puts heredoc files under `$TMPPREFIX`, `/tmp/zsh` by default, and Seatbelt denies `/tmp`. Agents commit with heredocs, so without a fix every commit fails (#206, #220). `seatbelt()` sets `TMPDIR` after our own `env`, so `TMPPREFIX` is derived from it inside the sandbox, in front of each command.
- `bwrap` keeps its own argv, while `sandbox-exec` execs the command and leaves `sh -c …`. A check that looks for a sandbox's process looks for both.
- Playwright starts Chromium with `--no-sandbox`, which Seatbelt needs: macOS refuses nested sandboxes.
- macOS's `tmpdir()` is a symlink (`/var` to `/private/var`) and the sandbox sees real paths, so paths go through `realpath`.
- `NO_COLOR` is set because agents read command output and paste it into PRs.

## Turns and tickets (`main.mts`, `lib/agent.mts`)
- Sandcastle's `sandbox.run()` has no `output` option, so `structuredTurn` asks for JSON in a tag, checks it against a schema and retries once.
- A usage limit can end a turn "successfully", with the limit message as its only output, so short output is checked for it.
- A `<followup>` whose title is only dots is the template from `rules.md` echoed back, and is dropped.
- A PR is checked again right before its merge, because another one may have merged while it waited. If it is now behind, the next poll catches it up.
- A parked worktree whose ticket is picked up again is taken off the parked list, since `createSandbox` reuses it.
