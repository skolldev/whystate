# 4. Agents are read-only by default

Status: accepted (2026-12-12)

## Decision
MCP tools are read-only by default. Write tools (patch state, call a store method) exist behind an explicit flag.
- Revised in #227: the tool registry marks each tool as writing to the app or not, and both front ends, `whystate mcp` and `whystate query`, serve a write tool only behind the same opt-in, which comes with the first write tool.

## Why
Letting an agent put the app into a state to reproduce a bug is valuable, but changing a running app should be a deliberate choice.
