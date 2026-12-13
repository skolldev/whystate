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

3. Once the run is green, approve both staged packages. Each approve asks for your two-factor code, and only then can users install the version:

   ```sh
   npm stage list whystate
   npm stage approve <stage-id>
   npm stage list ngx-whystate
   npm stage approve <stage-id>
   ```

   `npm stage view <stage-id>` and `npm stage download <stage-id>` show what was staged first. Approve both: the two packages are released at one version.

The push starts the `release` workflow (`.github/workflows/release.yml`). Its first job fails, before anything is installed, unless the tag is `v` plus both packages' version and the tagged commit is on `main`. Then it runs the `ci` workflow (`.github/workflows/ci.yml`) as a job, the same checks as a PR, including `pnpm check` and `pnpm check:packed`. Last, a publish job that needs both builds the packages and stages them on npm with provenance (`npm stage publish`). It alone gets an OIDC token, which npm takes in place of an access token (trusted publishing) and which signs the provenance. The token can stage but not approve, so nothing reaches users without step 3.

The step 1 PR already fails CI if the two versions differ, or if either package's `repository` isn't what npm's provenance needs (`git+https://github.com/skolldev/whystate.git`, with `directory` set to the package's folder): `pnpm check:packed` reads both from the packed `package.json`.

If the tag was wrong, delete it (`git push origin :refs/tags/v0.2.0`), fix the versions in a PR and tag again. If the run failed after staging one package, re-run it: a package whose version npm has already published is skipped. A staged one isn't, since `npm view` doesn't see it: approve or reject that stage first (`npm stage list`, `npm stage reject <stage-id>`). A staged version that turns out wrong is rejected the same way, and is never installable. A version npm already has can't be published again, so a broken release is fixed by bumping to the next one.

Prerelease versions (`0.2.0-rc.1`) aren't supported: the workflow would publish them under npm's `latest` tag.

## One-time setup

- Each package on npmjs.com (Settings → Trusted Publisher) trusts GitHub Actions in `skolldev/whystate`, workflow `release.yml`, with "Allow npm publish" left unchecked, so it may only stage. No npm token exists: the repository has no npm secret, npm accepts a stage only from that workflow, and only the maintainer's two-factor approval publishes it, so no agent or sandbox can publish. Renaming `release.yml` breaks releases until both trusted publishers name the new file.
