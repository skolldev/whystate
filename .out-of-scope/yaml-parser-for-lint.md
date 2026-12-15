# A YAML parser for the pin lint

`tools/lint/angular-build-pins.ts` reads the `overrides` map of `pnpm-workspace.yaml` with line matching. It doesn't get a YAML parser.

## Why this is out of scope

The lint reads one file, which is ours, and one map in it, whose entries are flat `key: value` lines:

```yaml
overrides:
  sass: 1.108.2
  'chokidar@^6': 6.0.0
```

It can't go wrong silently. A line in the map that it can't read fails the lint with a message that says how to write it, and a missing or empty map fails too. So valid YAML it doesn't support, such as a flow map or a multi-line value, costs whoever writes it one edit.

A parser would add a dependency to keep up to date, and would only allow forms of the file that we have no reason to use.

Reconsider this if the lint has to read a part of the file that isn't flat, or a YAML file we don't write ourselves.

## Prior requests

- #260: "The pin lint parses pnpm-workspace.yaml by hand"
