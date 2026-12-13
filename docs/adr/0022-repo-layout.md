# 22. Repo layout

Status: accepted (2026-12-12)

## Decision
One repo, pnpm workspace, using the Angular CLI for the Angular parts (no Nx). Packages:
- the Angular library (`withWhyState`, `provideWhyState`);
- a shared protocol package: event types and the serializer;
- a CLI package with the daemon and the MCP server;
- the sidecar app;
- the demo app.
- Revised in #85: the Angular library's build is `ng build` followed by an esbuild pass that bundles the protocol into the library's bundle, because the protocol is never published and ng-packagr leaves every bare import external. It depends on undocumented ng-packagr output: the bundle's and the types' file names, and the side-effect-only `import "@whystate/protocol"` its type bundler leaves behind, which the pass strips. `pnpm --filter ngx-whystate build` fails if `dist/` still names a `@whystate/*` package or the files move, and `pnpm check:packed` fails if the installed package doesn't build into an app.
