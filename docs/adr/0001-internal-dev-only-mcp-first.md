# 1. Internal first, dev only, MCP first

Status: accepted (2026-12-12)

## Decision
- Built for our own team's apps first, kept clean enough to open-source later.
  - Revised in #81: published to public npm as 0.x (`ngx-whystate` and `whystate`), with no stability promise, so the first pilot, a customer project, can install it normally. Our own use still comes first; issues from outside the team are lower priority.
- Runs in local development only and is stripped from production builds. Where events are sent is swappable, so staging/QA can be added later.
- The MCP server ships before the sidecar UI.
  - Revised in #227: agents reach the tools over MCP or, where MCP is blocked or unsupported, with `npx whystate query`, as peers. Both serve the same tools from one registry, so each tool's description stays its one contract. What ships before the sidecar is the tools, not MCP in particular.
  - Revised in #243: a description is no longer the tool's contract. ADR 30 says what it holds.

## Why
Proving the idea on a real app matters more than polish for strangers. MCP-first is cheap (no UI) and tests the hardest part, cause tracking, early: if an agent can't explain why a value changed, the sidecar won't feel good either.
