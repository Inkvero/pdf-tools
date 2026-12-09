# Releasing

**Pull request → merge to `main` → publish to npm.** Merging is the approval. A release is just a pull request that changes the package version. When it merges, `.github/workflows/release.yml` publishes that version to npm with trusted publishing (OIDC, no npm token, provenance attached automatically). Then it creates the `v<version>` tag and a GitHub Release.

One package is published, `@inkvero/pdf-tools`, from the repository root. Its changelog is `CHANGELOG.md`.

## The first release

Until the first release the package is marked `"private": true`, so that nothing can be published by accident. The pull request for the first release removes it first (changesets does not version a private package), then runs `npm run version-packages`, which turns the pending changeset into version `0.1.0` and `CHANGELOG.md`. Version `0.1.0` is published once by hand, in the order given in [One-time setup](#5-one-time-setup-maintainers).

## 1. Add a changeset to your pull request

Every pull request that changes the published package adds a changeset:

```sh
npx changeset
```

Choose the bump (patch, minor, major) and write one line for the changelog. This creates a small Markdown file in `.changeset/`; commit it with your change. Pull requests that only touch docs or CI need no changeset.

Before 1.0, a breaking change is a **minor** bump and everything else a patch.

Merging a pull request with only a changeset publishes nothing. The version doesn't change until a release pull request.

## 2. Cut a release pull request

When a release makes sense (a maintainer decides):

```sh
git switch -c release-<version> origin/main
npm run version-packages     # changeset version + lockfile sync
git diff                     # review the version bump and CHANGELOG.md
```

`npm run version-packages` runs `changeset version`, which consumes the pending changesets, bumps `package.json` and writes `CHANGELOG.md`. It then runs `npm install --package-lock-only`. Without that step, `package-lock.json` would still list the old version, and `npm ci` (in CI and in the release job) would fail.

Open the pull request. Its **Release dry run** CI job shows what merging would do. The "Release preview" step says which version would be published, or "no release". The job also runs `npm publish --dry-run` with the dist-tag that would be used.

## 3. Prereleases (pre mode)

```sh
npx changeset pre enter alpha     # or beta / rc; commit .changeset/pre.json
npm run version-packages          # 0.2.0-alpha.0, 0.2.0-alpha.1, ...
npx changeset pre exit            # when the final 0.2.0 is next
npm run version-packages          # 0.2.0
```

Any version with a prerelease part (`-alpha.1`, `-beta.0`, ...) is published with `--tag next` and marked as a prerelease on GitHub, so `npm install @inkvero/pdf-tools` does not pick it up. A plain version (`0.2.0`) goes to `latest`.

## 4. What happens on merge

On every push to `main`, the `Release` job (environment `npm`, `main` only) runs `scripts/release-check.mjs`. The package is published only if **both** hold:

1. its version differs from the previous commit (`HEAD~1`), and
2. `<name>@<version>` is not on npm yet.

Otherwise it stops with "no release" in the job summary. That covers docs and feature merges and re-runs after a successful publish.

For a release, the job then:

1. runs `npm ci`, installs the tools the tests compare against (as in `ci.yml`), then `npm run typecheck`, `npm run lint`, `npm run test:untimed` and `npm run build`. `test:untimed` is every test except the `timed` project (the tests that measure time): those ran in CI on the pull request, on the same tree, before the merge, and a repeat on one more runner could only stop a publish by chance,
2. runs `npm publish --tag next|latest`,
3. runs `gh release create v<version>`, which creates the tag on the merge commit. The notes are that version's section of `CHANGELOG.md`.

The job also checks that npm is at least 11.5.1, which trusted publishing requires.

Re-running the job is safe:

- After a failed publish, the version is still unpublished, so the re-run publishes.
- After a successful publish but a failed tag/Release step, the re-run skips publishing and creates the missing tag and Release.
- If everything already succeeded, the re-run does nothing.

### Recovery: run the release by hand

A re-run repeats the original push, so it can't help when the version is no longer "new" relative to `HEAD~1`. For example, the release job failed before publishing, and a fix for the job itself was merged afterwards. For that case, `release.yml` can also be started manually:

```sh
gh workflow run release.yml --ref main
```

(or Actions → Release → Run workflow, branch `main`.)

A manual run publishes the current version on `main` **if it is not on npm yet**, even when it did not change in the last commit. It also requires that version to have a `## <version>` section in `CHANGELOG.md`, that is, a version cut by `npm run version-packages`. Without one, the run fails with "manual run refused: CHANGELOG.md has no \"## <version>\" section …" and publishes and tags nothing, so a scaffold or hand-edited version can't be published by hand. If a version is already on npm, it is not published again, and the run only creates the `v<version>` tag and GitHub Release if they are missing. npm errors other than "not found" still fail the job, as on a push. The run is limited to `main`, both by the job's `if` and by the `npm` environment's branch policy.

Trusted publishing checks the **workflow file name** (`release.yml`) and the environment (`npm`), not the event that started it. A manual run is the same file in the same environment, so it publishes exactly like a push. The tag and Release point at the commit that was built: the tip of `main` when the run started.

## 5. One-time setup (maintainers)

Trusted publishing is configured on npmjs.com, not in this repository, and only for a package that already exists there. So the very first version, `0.1.0`, is published once by hand, and everything after it goes through the flow above. The first release pull request sets the version to `0.1.0` and removes `"private": true`. The first release happens in this order:

1. Make the repository public.
2. Merge the release pull request. The `Release` job runs, sees a version that is not on npm yet, runs the tests and tries to publish. Its publish step fails, because no trusted publisher exists yet. That is expected: nothing is published, and no tag or GitHub Release is created. Merge it with a merge commit or a squash: with a rebase merge of a branch with several commits, the push-triggered check compares with a commit that already has the new version and reports no change. Nothing breaks then either, and the manual run in step 5 still creates the tag and the release.
3. Publish `0.1.0` once by hand, from a clean checkout of `main` in a maintainer's terminal (npm asks for two-factor authentication):

   ```sh
   git clone https://github.com/Inkvero/pdf-tools && cd pdf-tools
   npm ci && npm run typecheck && npm run lint && npm test && npm run build
   npm publish --access public
   ```

   `npm publish` (and `npm pack`) runs the build again first, through the `prepack` script, so `dist` cannot be left out.

4. Set the trusted publisher: on npmjs.com → the package → Settings → **Trusted publishing** → GitHub Actions:
   - Organization or user: `Inkvero`
   - Repository: `pdf-tools`
   - Workflow filename: `release.yml`
   - Environment: `npm`

   npm does not validate the fields when you save them.
5. Run the Release workflow by hand (`gh workflow run release.yml --ref main`). It finds `0.1.0` on npm, publishes nothing, and creates the `v0.1.0` tag and the GitHub Release.

Then, under the package's Settings → Publishing access, choose **Require two-factor authentication and disallow tokens**. Trusted publishing keeps working; tokens stop working.

The manual run in step 5 does not publish, so it does not exercise trusted publishing: the next release pull request is the first to do that. npm may drop a trusted publisher configuration that goes unused; if a later release fails to authenticate, set it again.

The `npm` GitHub environment is limited to `main`. Error `ENEEDAUTH` or `E403` on publish usually means one of the four fields doesn't match exactly (it's case-sensitive).
