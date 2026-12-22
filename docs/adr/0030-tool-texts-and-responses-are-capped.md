# 30. Tool texts and responses are capped

Status: accepted (2026-12-15)

## Decision
- A tool's description and its inputs' descriptions say only what an agent needs before the call: which tool to choose and how to fill its inputs, plus the few facts without which it would draw a wrong conclusion from a correct result. They don't list result fields, error conditions or how whystate works inside.
- What an agent is told sits in three places:
  - each tool's own text, enough to call that tool correctly on its own;
  - the server's `instructions`, which explain once what the tools share: sessions and entries, how a store is named, confidence and tagged values. `whystate query --help` prints the same text, since the CLI has no handshake to deliver it;
  - results and error messages, which explain themselves. A result field that needs a sentence is renamed or dropped, and an error says what to pass instead.
- No description points to another tool's description for an explanation. Naming another tool as the one to use instead, or next, is fine.
- Sizes are capped, and `pnpm check` fails over a cap:
  - `tools/list`: 12,000 bytes, and 2,000 for any one tool;
  - `instructions`: 1,500 bytes;
  - any one response: 20,000 bytes of compact JSON. A list returns the items that fit and the total that matched. A value too large is replaced by a marker giving its size, at a path an agent can ask for.
- Built in #241: the response cap is applied when answering, not checked by `pnpm check`. It is `RESPONSE_CAP` in `packages/whystate/src/fit.ts`, which applies it to every answer but the export `export_session` writes to a file. The marker, `{"$type":"Omitted","bytes":n}`, is defined in `@whystate/protocol` and made only when answering. A value in a list item over `ITEM_VALUE_CAP`, 2,000 bytes, becomes one before any item is dropped; `get_state` replaces the largest values inside the value asked for, and cuts a value with none worth replacing, such as one long string, giving its `start`.
- Built in #243: `tools/list` is 10,199 bytes, down from 35,725, its largest tool `list_entries` at 1,860, and `instructions` is 1,463. The caps on them are `TOOLS_LIST_CAP`, `TOOL_CAP` and `INSTRUCTIONS_CAP` in `packages/whystate/test/tools.spec.ts`, a seam 3 test that reads both through a real MCP client and prints each tool's size when one is over. It also fails when a tool's text contains the word "description", the mark of a pointer to another tool's text. Both texts are in `packages/whystate/src/tools.ts` (`INSTRUCTIONS`, `TOOLS`), one wording for both front ends. An input without a description, such as `kind` or `limit`, is explained by its name, type and default: MCP clients read those from the schema, and `whystate query <tool> --help` prints them.
- A cap is raised, and a tool is added, only by a person's decision: the ticket names the new number or the tool.
- There is no help tool, no MCP resource and no `outputSchema`.
- This replaces the earlier rule that a tool's description is its whole contract (#82, #227). A tool's contract is its name, its inputs and its behaviour, which the tests at seams 1 and 3 hold.

## Why
- Every byte of `tools/list` is loaded into every agent session, used or not, and competes with the task for the agent's attention. By 0.1.2 it was 36 KB for 11 tools (the Helm pilot's F11, #230). Each ticket added the sentences that made its tool's contract complete, and nothing pushed back.
- A cap that fails the build is what pushes back. A rule about brevity alone loses to each justified sentence, and the orchestrator merges on green CI, so the cap is a number an agent may not change on its own.
- Shared explanations used to sit in one tool's description with the others pointing to it. A client that loads tools on demand may not have that tool loaded, and an agent filling one tool's inputs doesn't read another's text.
- A help tool is one more definition to load, and a round trip agents rarely make. It can be added if agents are seen misreading results.
- Short descriptions only move the cost if responses are unbounded, so responses are capped too. One `path_history` call on a whole state returned 17 KB on the small `shop` test fixture.
