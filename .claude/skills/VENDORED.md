# Vendored skills

These skills are copied word for word from `mattpocock-skills@1.3.1` (MIT, see `LICENSE-mattpocock-skills`), copied on 2026-12-12. Executors in the bwrap sandbox can't see host plugins, so the orchestrator relies on these copies ([ADR 0026](../../docs/adr/0026-autonomous-agent-flow.md)).

| Skill | Source path | Why it's here |
| --- | --- | --- |
| `implement` | `skills/engineering/implement` | First prompt of every executor session |
| `retro` | `skills/engineering/retro` | Second prompt of every executor session |
| `tdd` | `skills/engineering/tdd` | Called by `implement` |
| `code-review` | `skills/engineering/code-review` | Called by `implement` |
| `codebase-design` | `skills/engineering/codebase-design` | Called by `tdd` |
| `writing-for-agents` | `skills/productivity/writing-for-agents` | Called by `retro` |
| `pr` | `skills/engineering/pr` | Writes the PR body |

## Rules

- Don't edit these files, except for the local additions listed here. Keep them when updating.
  - `code-review`: the Spec brief's items (d), edge-case inputs (retro #18), (e), tool behaviour against what ADR 30 puts in tool descriptions (retro #19, revised for ADR 30), and (f), open choices recorded under `Assumptions:` in commit bodies (#35); and, in both the Standards and Spec briefs, the line not to report on commit-message trailers (#98).
  - `implement`: commit the work, then run `code-review`, then commit the review's fixes as a follow-up commit (#63).
- Otherwise, put changes for unattended runs in the orchestrator's prompts under `.sandcastle/`.
- To update, copy the same folders from the new plugin version over these ones and update the version and date above.
