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

The push starts the `release` workflow (`.github/workflows/release.yml`). It fails before publishing unless the tag is `v` plus both packages' version and the tagged commit is on `main`. Then it runs `pnpm check` and `pnpm check:packed`, builds, and publishes both packages with npm provenance.

If the tag was wrong, delete it (`git push origin :refs/tags/v0.2.0`), fix the versions in a PR and tag again. A version npm already has can't be published again: bump to the next one.

## One-time setup

- An npm automation token, made by the account that owns both package names, saved as the repository secret `NPM_TOKEN`. It lives nowhere else, so no agent or sandbox can publish.
