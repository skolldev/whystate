# 36. Build, release and lint details

Status: accepted (2026-12-15)

Decisions that stood in code and workflow comments until ADR 31. ADR 22 covers the repo layout and the library's build, `docs/releasing.md` the release steps and `docs/agents/testing.md` how to run the checks.

## Builds (`packages/*/scripts/build.ts`)
- Both bundle `@whystate/protocol` from its sources, because it is never published. Everything in `dependencies` and `peerDependencies` stays external, with its subpaths.
- `ngx-whystate`'s build builds the protocol first. `ng build` reads the protocol's types from its `dist`, and without them fails with misleading errors such as `never` types in `connection.ts`.
- Its esbuild pass targets ES2022, as the Angular build does, so nothing is lowered twice. It leaves tree shaking off: the app's build drops what it doesn't use.
  - Built in #235: that pass replaces `NGX_WHYSTATE_VERSION` with the package's version, and the build fails if the bundle doesn't hold it. Run from source, as in the tests and the demo, the name is undefined and the app sends no version; the seam 1 tests set it as a global to play an app of another version.

## The packed-install checks (`packages/*/scripts/check-packed-install.ts`)
- **`whystate`:** installs the tarball with npm outside the workspace, starts the daemon from it, connects `whystate mcp` and compares the tools it lists with those in the sources. It speaks MCP over stdio by hand, so that nothing is installed beyond the package under test.
- **`ngx-whystate`:** installs the tarball into a minimal Angular app and builds that for development and production. The production build must hold no whystate code. The development build must hold some, or the production check would prove nothing. The app uses the versions the library is developed against.
  - Built in #255: it also serves the app with `ng serve`, clicks its button in Chromium and reads the change's stack from a daemon run from source (`packages/demo/scripts/check-trimmed-stack.ts`, in the demo package because Playwright is installed there). The stack must start in the app's own store file and hold only frames from the app's `src/`, which guards `INTERNAL_FRAMES` (ADR 16) for an app that installs whystate from npm. There whystate, NgRx and Angular are all prebundled under `vite/deps/`, so the check fails without that pattern. The `node_modules/ngx-whystate/` pattern matches only where nothing bundles the package, such as in Node, so a dev server doesn't reach it. The app sets `cli.cache.environment` to `all`, as the demo does: with `CI` set the Angular CLI turns prebundling off, and nothing is trimmed. Its store has its own file because esbuild names the source files in a bundle only when there are several, and the check reads those names. `cleanUp` stops passing on the children's stderr before it stops them, because esbuild prints a Go deadlock trace when `ng serve` is killed. The scratch folder's removal is retried, because on Windows a process that has just been stopped can still hold its files.
  - Revised in #256: `sourceOf` (`packages/demo/e2e/frames.ts`) reads a frame's source file from the source map the dev server serves, not from the names esbuild writes as comments. Any other line that starts like one gave a wrong answer. So the store no longer needs its own file for the check to name it; it keeps one, so the check can tell the store's frame from the rest of the app's.
- Both check that the tarball holds `LICENSE`, which MIT requires, and `README.md`, which npm shows; and that its `package.json` has the `repository` that npm's provenance needs and the same version as the other package. The other package's version comes from its source, since packing keeps it.
- `whystate` is packed with `pnpm pack`, not `npm pack`, because pnpm turns `workspace:` versions into real ones, as publishing does. `ngx-whystate` is packed from `dist/`, where the library build writes its `package.json`.
- The search for leaked `@whystate/*` imports skips source maps and the README, which name those packages legitimately.

## Lint scripts (`tools/lint/`)
- **`angular-build-pins.ts`:** the `overrides` in `pnpm-workspace.yaml` must equal the versions `@angular/build` pins. With two candidates, pnpm hands peers to importers in an order that differs between runs, and CI's lockfile check fails on a lockfile nobody changed (#199).
- **`shell-syntax.ts`:** agents edit `scripts/*.sh` without being able to run them, so a syntax error would otherwise reach a person first. It skips where there is no working `bash`. The script goes in on stdin, since WSL's `bash.exe` sees another filesystem.
- **`tarball-files.ts`:** reads gzip and tar in Node, so it needs no `tar` on Windows. It handles only what npm writes: octal sizes, pax `path` records and GNU long names. An archive it can't read to its end is an error, never a partial list.
- **`tarball-files-fails.ts`:** uses fixture tarballs because the packed-install checks rebuild their package, so deleting a build output can't prove that they fail.
- **`commands.ts`:** on Windows, `pnpm`, `npm` and every `node_modules/.bin` command is a batch shim that Node can't spawn without a shell. They run through `cmd.exe` with every argument escaped twice, because the shim passes its arguments on with `%*` and cmd parses them again. Stopping one ends the whole process tree, since killing `cmd.exe` would leave the program running.
- `eslint.config.js` ignores both `tools/lint/fixtures/` and `fixtures/`. ESLint uses the config nearest to each file, so for a file under `tools/lint/` the patterns are relative to that folder.
- The ESLint rule against literal entry ids allows `since: 0`, which is the start of the log and not an id.

## CI (`.github/`)
- `ci.yml` runs on every PR and again on each push to `main`. Branch protection merges a PR only when it is up to date and green, so the second run tests the same files: a failure there means a flaky test or drift outside the repo. The orchestrator doesn't read its result, so a red `main` doesn't hold merges.
- Its concurrency group is `ci-<ref>` and `release.yml`'s is `release`, so a release's call to `ci.yml` can't cancel or wait on another run, or on itself.
- The lockfile check uses `--lockfile-only --fix-lockfile`. `--frozen-lockfile` only checks that the lockfile satisfies the manifests, and plain `--lockfile-only` doesn't resolve again when it does, so both miss a swapped peer variant.
- CI installs `bubblewrap` and turns off AppArmor's block on unprivileged user namespaces, so that the token-leak test runs for real. `WHYSTATE_REQUIRE_BWRAP=1` turns that test's skip into a failure.
- `release.yml`'s checkout fetches the whole history, to check that the tag is on `main`. Only its publish job gets an OIDC token. A running release is never cancelled, and each publish step skips a version npm already has, so a release that failed halfway can be re-run.
- Dependabot uses `increase-if-necessary` for `@ngrx/signals`: it bumps the exact dev pin and leaves the caret peer range, which every minor already satisfies, alone.
- The dependencies in `ignoredBuiltDependencies` are optional native speed-ups for the Angular CLI. Everything works without them.
