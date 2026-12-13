# Releasing

`ngx-whystate` and `whystate` are published to npm together, always at the same version. `@whystate/protocol` is never published: both packages bundle it. Only the maintainer releases. Agents never push tags or publish.

To cut a release:

1. In a normal PR, set `version` in both `packages/ngx-whystate/package.json` and `packages/whystate/package.json` to the new version, say `0.2.0`. Merge it.
2. Tag the merge commit on `main` and push the tag:

   ```sh
   git fetch origin
   git tag v0.2.0 origin/main
   git push origin v0.2.0
   ```

The push starts the `release` workflow (`.github/workflows/release.yml`). Its first job fails, before anything is installed, unless the tag is `v` plus both packages' version and the tagged commit is on `main`. Then it runs the `ci` workflow (`.github/workflows/ci.yml`) as a job, the same checks as a PR, including `pnpm check` and `pnpm check:packed`. Last, a publish job that needs both builds the packages and publishes them with npm provenance. It alone gets an OIDC token, which npm takes in place of an access token (trusted publishing) and which signs the provenance.

The step 1 PR already fails CI if the two versions differ, or if either package's `repository` isn't what npm's provenance needs (`git+https://github.com/skolldev/whystate.git`, with `directory` set to the package's folder): `pnpm check:packed` reads both from the packed `package.json`.

If the tag was wrong, delete it (`git push origin :refs/tags/v0.2.0`), fix the versions in a PR and tag again. If the run failed after publishing one package, re-run it: a package whose version npm already has is skipped. A version npm already has can't be published again, so a broken release is fixed by bumping to the next one.

Prerelease versions (`0.2.0-rc.1`) aren't supported: the workflow would publish them under npm's `latest` tag.

## One-time setup

- Each package on npmjs.com (Settings → Trusted Publisher) trusts GitHub Actions in `skolldev/whystate`, workflow `release.yml`. No npm token exists: the repository has no npm secret, and npm accepts a publish only from that workflow, so no agent or sandbox can publish. Renaming `release.yml` breaks releases until both trusted publishers name the new file.
