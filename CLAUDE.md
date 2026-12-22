# whystate

A dev tool for Angular NgRx SignalStore that records every state change with its cause. It exposes the history to agents through an MCP server and to people through a sidecar UI that is planned, not built yet. Read `README.md`, `GLOSSARY.md` and the ADRs in `docs/adr/` before designing or building anything.

## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues on skolldev/whystate, using the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The default label names: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the root and ADRs in `docs/adr/`. See `docs/agents/domain.md`.

### Autonomous flow

An orchestrator builds `ready-for-agent` tickets in sandboxed sessions and merges them on green CI. See `docs/agents/orchestrator.md`.

### Tool contracts

A tool's description and its inputs' descriptions tell an agent when to use the tool and how to call it, and no more. What the tools share is in the server's `instructions`; the rest is left to results and errors. All of it is in the tool registry (`packages/whystate/src/tools.ts`), under size caps that fail `pnpm check`. Read ADR 30, which has the rules, before adding or changing a tool.

### Comments

Code carries no comments: `pnpm lint` fails on one. The reasons behind surprising code are in the ADRs, which name the function or file, so search `docs/adr/` for it before changing it. See ADR 31 for where to put what you would have written.

### Testing

Testing: see `docs/agents/testing.md` before writing or changing a test.
