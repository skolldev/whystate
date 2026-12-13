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

The push starts the `release` workflow (`.github/workflows/release.yml`). Its first job fails, before anything is installed, unless the tag is `v` plus both packages' version and the tagged commit is on `main`. Then it runs the `ci` workflow (`.github/workflows/ci.yml`) as a job, the same checks as a PR, including `pnpm check` and `pnpm check:packed`. Last, a publish job that needs both builds the packages and publishes them with npm provenance. It alone gets the npm token and the OIDC token provenance signs with.

The step 1 PR already fails CI if the two versions differ, or if either package's `repository` isn't what npm's provenance needs (`git+https://github.com/skolldev/whystate.git`, with `directory` set to the package's folder): `pnpm check:packed` reads both from the packed `package.json`.

If the tag was wrong, delete it (`git push origin :refs/tags/v0.2.0`), fix the versions in a PR and tag again. If the run failed after publishing one package, re-run it (all jobs: the publish job needs the checks): a package whose version npm already has is skipped. A version npm already has can't be published again, so a broken release is fixed by bumping to the next one.

Prerelease versions (`0.2.0-rc.1`) aren't supported: the workflow would publish them under npm's `latest` tag.

## One-time setup

- An npm access token that can publish both packages, made by the account that owns both package names, saved as the repository secret `NPM_TOKEN`. If npm gives it an expiry date, renew it before then. It lives nowhere else, so no agent or sandbox can publish.
