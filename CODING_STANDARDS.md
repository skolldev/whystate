# Coding standards

Judgement rules for reviewing whystate code. Anything a linter or CI can check belongs there, not here.

- **The daemon refuses bad app input when it arrives.** A message it can't apply is logged and dropped in its handler, before anything is stored. Whatever the daemon stores must be answerable later, so a query or a log trim never fails because of stored data. Ask what a later query or trim does with each value the diff stores.
- **Anything the app and the daemon must agree on lives in `@whystate/protocol`.** Ports, hosts, paths, message shapes and versions are defined once there and imported by both sides. They are never duplicated and kept in sync by comments. The same goes for what an agent is told about the wire format, such as tag shapes and path syntax: it is defined in `@whystate/protocol` next to the code that produces it, and MCP tool descriptions import it rather than restate it.
- **`ngx-whystate` does nothing outside dev mode.** Every code path that does work at runtime first passes an inline `typeof ngDevMode === 'undefined' || ngDevMode` check, so production builds strip it (ADR 18). Write the check inline rather than behind a helper, so the minifier can see it is constant and strip it reliably.
- **Anything held in memory per session is bounded** (ADR 6). A log, buffer or map that grows with app activity has a cap. If nothing reads it yet, it doesn't exist yet.
- **Tests sit only at the seams in the parent spec's Testing Decisions**: seam 1 (store method calls in, MCP answers out) and seam 2 (the Playwright smoke test). Nothing between the store call and the MCP answer is mocked, and no test asserts on internal data structures, patch shapes or the wire format. See `docs/agents/testing.md`.
