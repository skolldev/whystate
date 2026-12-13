# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root, or
- **`GLOSSARY-MAP.md`** at the repo root if it exists: it points at one `GLOSSARY.md` per context. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. In multi-context repos, also check `src/<context>/docs/adr/` for context-scoped decisions.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

Single-context repo (most repos):

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

Multi-context repo (presence of `GLOSSARY-MAP.md` at the root):

```
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← system-wide decisions
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← context-specific decisions
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_

### Revising an ADR

An ADR's decision can state *what* is done, *why*, and *how*. When the ticket conflicts with one, which part it conflicts with decides what you do:

- **The *how* can't meet the ticket.** The mechanism the ADR prescribes doesn't work, but what it is for and why still hold. Add a `Revised in #N:` note under that decision, where `#N` is your ticket, saying what you do instead and why the old way can't work. Then carry on. ADR 16's "Revised in #10" note is the example: `Events.on()` emits after the reducers run, so events are tapped by wrapping `dispatch` instead.
- **The ticket conflicts with the *what* or the *why*.** Stop as blocked and name the ADR and the conflict. Don't revise it yourself.

A revision note is one of five forms of change you may make to an existing ADR; another is a correction that leaves the meaning unchanged, such as a typo, a broken link or a moved path. "An edit to an existing ADR is one of five forms" in `CODING_STANDARDS.md` lists them; any other change to an ADR's earlier text is a hard violation.
