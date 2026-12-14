# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

## Triaging a retro

Most retro findings should be declined. Take one only if it cost real time in the run and will recur on product tickets; take one finding per retro unless more clearly pass that bar. Decline findings about findings: a retro on a ticket that a retro produced is taken only when its run failed. Decline a new lint or check for a mistake that review caught once. Fix a finding of a line or two directly instead of filing a ticket for it.

## Before applying `ready-for-agent`

Check the ticket's readiness when you apply `ready-for-agent`, not later. Every MCP tool, option or message that an acceptance criterion names must either exist on `main` or be built by a ticket listed under Blocked by. If one doesn't, move that part of the criterion to the ticket that builds it, then apply the label.

Don't write that a check can't run in the sandbox without trying it: nested bwrap works there, and only `pnpm sandcastle:check`'s WSL interop check needs the host.

When the ticket, or an ADR it relies on, prescribes a mechanism that depends on a library's internals, confirm that the mechanism exists in the installed source, and cite in the ticket the function you checked. For NgRx, read `packages/ngx-whystate/node_modules/@ngrx/signals/fesm2022/ngrx-signals.mjs`. If the mechanism isn't there, settle a different one in the ticket before applying the label.

When an acceptance criterion says an existing test passes unchanged (or stays green, or needs no edits) and the ticket also changes behaviour, name that test's fixture or fake in the ticket. Read it against the planned change and confirm it still reaches the code the test asserts on. If the fixture or fake no longer does, the ticket says which gives way: the test, or the behaviour change.

Then check for overlap. The orchestrator runs up to three tickets at once and does not check whether they edit the same code, so triage keeps overlapping tickets apart. Compare the ticket with every other open `ready-for-agent` ticket, including claimed (assigned) ones. Do this each time the label is applied, also when a ticket comes back from `needs-info`. Ticket B is blocked by ticket A when:

1. B needs code that A introduces.
2. B depends on a design A will settle, such as the entry shape, a message type or an MCP tool's description.
3. Both will change the same file or the same shared test harness.

The hotspots so far: the event log's entry shape, `sessions.ts`, the tool descriptions in `tools.ts`, `withWhyState` and `WhyStateConnection`, and the seam 1 harness and its spec setup.

For each overlap, add a native `blocked_by` link. The ticket that settles the shared design goes first. If neither does, the lower-numbered ticket goes first. Give the reason in the blocked ticket's "Blocked by" section, for example `#16 (overlap: both rewrite the seam 1 harness)`. That way the executor knows it doesn't need #16's code. When a retro reports a collision that triage missed, tighten this rule.
