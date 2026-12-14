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

The contract of each tool is its description, and its inputs' descriptions, in the tool registry (`packages/whystate/src/tools.ts`): that text is what agents read, over MCP (`whystate mcp`) and from the shell (`whystate query`). Read them before adding or changing a tool.

### Testing

Testing: see `docs/agents/testing.md` before writing or changing a test.
