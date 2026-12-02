# Release channels — `latest` and `nightly`

This file defines how `npx cloudroom-npx@latest` and
`npx cloudroom-npx@nightly` work, how versions are chosen, and what CI is
allowed to publish.

## 1. The two commands

### Stable

```bash
npx cloudroom-npx@latest
```

- Resolves the npm `latest` dist-tag.
- Starts the same launcher as Cloudroom's `room-runtime`.
- Uses the default data folder and ports unless the user overrides them.
- Should be the version a normal user runs.

### Nightly

```bash
npx cloudroom-npx@nightly
```

- Resolves the npm `nightly` dist-tag.
- Built from the fork's `npx` branch.
- May be unstable.
- Moves independently of `latest`.
- Uses the same smoke gate before publishing.

Both commands are one command in one terminal. `Ctrl+C` stops the server, host
daemon, and provider children.

## 2. npm dist-tags

| Tag | Purpose | Version rule |
|---|---|---|
| `latest` | Stable release | Non-prerelease, for example `0.1.0`. |
| `nightly` | Automated build from `npx` | Prerelease, for example `0.1.1-nightly.123456789.1`. |
| `alpha` / `beta` | Optional later channel | Prerelease only. Not required for v1. |

A dist-tag is only a pointer. It does not change the package contents. If a
release is broken, move the tag back to the previous working version. Never
republish the same version.

## 3. Versioning

The stable version lives in:

```text
gui/packages/room-runtime/npx/release.json
```

Initial content:

```json
{
  "version": "0.1.0"
}
```

Rules:

- The first stable release is `0.1.0`, not a prerelease, so `@latest` works on
  day one.
- Before a later stable release, bump `release.json` to the next version.
- The nightly version is derived from the stable base:

  ```text
  <major>.<minor>.<patch + 1>-nightly.<GITHUB_RUN_ID>.<GITHUB_RUN_ATTEMPT>
  ```

  Example: base `0.1.0` → `0.1.1-nightly.123456789.1`.
- Nightly versions are not committed to `release.json`. The staging script
  receives the generated version through `--version`.
- Never publish a version that already exists on npm.
- Never use `0.0.0` or `0.0.0-dev` in a published package.

The `prepare-nightly-version.mjs` script implements the derivation. It must:

- read `release.json`,
- validate a `major.minor.patch` semver core,
- require positive integer run id and attempt,
- print only the derived version to stdout,
- exit non-zero with a clear message on invalid input.

## 4. Release flow

```text
local build
  -> source smoke (smoke:boot)
  -> build Rust core
  -> stage dist-publish/
  -> npm pack
  -> tarball smoke (install, start, health, shutdown)
  -> upload tarball artifact
  -> WSL2 artifact test
  -> CI publish exact tarball
  -> verify npm dist-tag
  -> clean-machine npx test
```

The publish step must use the exact tarball that passed the smoke test. Do not
rebuild between smoke and publish.

## 5. CI workflow

The workflow is:

```text
.github/workflows/publish-npx.yml
```

### Triggers

```yaml
on:
  workflow_dispatch:
    inputs:
      npm_tag:
        type: choice
        options: [latest, nightly]
        default: latest
      dry_run:
        type: boolean
        default: true
  schedule:
    - cron: "0 3 * * *"
```

The scheduled run publishes `nightly` for real. A manual run defaults to a dry
run so a mistaken click cannot publish.

### Jobs

1. **build-and-smoke**
   - Checkout the fork.
   - Set up pnpm from `gui/package.json` (`10.34.9`).
   - Set up Node from `gui/.nvmrc` (`22.23.4`).
   - Run Node/pnpm steps in `gui/` (`working-directory: gui`).
   - `pnpm install --frozen-lockfile`.
   - `pnpm exec turbo run build --filter=room-runtime`.
   - Install Rust 1.89+ and build the core from the repository root:
     `cargo build --release --locked --manifest-path core/Cargo.toml`.
     From `gui/`, the manifest path is `../core/Cargo.toml`.
   - `pnpm --filter room-runtime smoke:boot`.
   - Resolve the version:
     - `latest`: read `npx/release.json`.
     - `nightly`: run `prepare-nightly-version.mjs`.
   - Stage: `node packages/room-runtime/npx/stage-package.mjs --version "$VERSION"`.
   - Pack: `cd packages/room-runtime/dist-publish && npm pack --json`.
   - Run `node packages/room-runtime/npx/smoke-tarball.mjs <tarball>`.
   - Upload the `.tgz` as an artifact.
   - Use `timeout-minutes: 60` and cache pnpm/Cargo.

2. **smoke-node24**
   - Download the artifact.
   - Set up Node 24.
   - Install the tarball in a temp project.
   - Run the tarball smoke test.
   - Upload the log on failure.

3. **publish**
   - Runs only when `dry_run == false`.
   - Needs `build-and-smoke` and `smoke-node24`.
   - Downloads the exact artifact.
   - Publishes the tarball:
     ```bash
     npm publish ./cloudroom-npx-"$VERSION".tgz --tag "$NPM_TAG"
     ```
   - Has `environment: npm-release`.
   - Has `permissions: contents: read, id-token: write` only if using npm
     trusted publishing. For a first release, `NPM_TOKEN` in the
     `npm-release` environment is simpler.
   - Must never print the token.

4. **verify-publish**
   - Retries `npm view` until the version and tag are visible.
   - Checks:
     ```bash
     npm view cloudroom-npx@"$VERSION" version
     npm view cloudroom-npx@"$NPM_TAG" version dist-tags
     ```
   - Fails on timeout.

5. **nightly schedule**
   - Same build-and-smoke path.
   - Generates a nightly version.
   - Publishes `--tag nightly`.
   - Verifies `npm view cloudroom-npx@nightly version dist-tags`.
   - Never touches `latest`.

### Concurrency

- All nightly publishes share one concurrency group so two runs cannot move the
  `nightly` tag at the same time.
- Stable publishes use a per-run group so they never wait on the nightly cron.

### Repository guard

Scheduled workflows run on forks too. To prevent a fork from publishing, guard
the schedule with a repository variable:

```yaml
if: github.event_name != 'schedule' || vars.ENABLE_NIGHTLY == 'true'
```

Set `ENABLE_NIGHTLY=true` only in the canonical fork. Manual dispatch still
works if the variable is unset.

## 6. Stable publish details

- `latest` must be a non-prerelease version.
- A manual dry run must produce an artifact and pass both smoke jobs before a
  real publish is allowed.
- The first real `latest` publish is T17. It requires:
  - T09 complete,
  - T11–T16 complete,
  - explicit user approval.
- After publishing, run a clean-machine test:
  ```bash
  cd /tmp
  npx --yes cloudroom-npx@latest
  ```
- Verify the app opens on `41886`, no Cloudroom account is required, and
  `Ctrl+C` stops the tree.

## 7. Nightly details

- The schedule builds from the fork's default branch (`npx`).
- The version is the next patch above `release.json`, with
  `-nightly.<runId>.<attempt>`.
- The nightly job uses the same source build, Rust core build, staging, pack,
  and tarball smoke as stable.
- It does **not** run typecheck or the full unit test suite again if the same
  commit already passed them. It may run the focused smoke gate only.
- It publishes with `--tag nightly`.
- It never publishes `latest`.
- If a nightly fails, `nightly` stays on the previous working build. Do not move
  the tag by hand.
- The post-release "republish nightly after a stable release" job from BB is
  optional for v1. The next scheduled run catches up. Add it later if the user
  wants nightly to be ahead immediately after a stable release.

## 8. Upstream sync

`.github/workflows/sync-upstream.yml` keeps the fork's `npx` branch current with
`davidondrej/cloudroom` `main`.

- Schedule: 01:15 UTC (06:45 IST), before the 03:00 UTC (08:30 IST) nightly.
- Clean merge: the workflow commits `Sync upstream Cloudroom <sha> (<date>)` and
  pushes it to `origin/npx`. The next nightly builds that commit.
- Conflict: the workflow aborts the merge, lists the conflicting files in the
  job summary, opens or updates the `Upstream sync conflict` issue with the
  `upstream-sync` label, and exits without pushing. The nightly builds the
  previous `npx` commit until a human resolves the conflict.
- A manual dispatch defaults to `dry_run: true`: it creates the merge commit
  locally and stops before pushing. Scheduled runs always push.
- The workflow never force-pushes and never resolves conflicts automatically.

## 9. Security

- Never commit an npm token.
- Prefer npm trusted publishing (`id-token: write`) when the npm account is
  ready. Otherwise use `NPM_TOKEN` stored in the `npm-release` environment.
- Only the publish job gets the token or OIDC permission.
- Pin GitHub Actions by SHA or version, matching the versions already used in
  `reference/cloudroom/.github/workflows/`.
- Do not publish from WSL2, a laptop, or a local shell.
- Do not upload build artifacts that contain secrets.

## 10. Failure handling

- If the build fails, no publish.
- If `smoke:boot` fails, no publish.
- If the tarball smoke fails, no publish.
- If Node 24 smoke fails, no publish.
- If the npm publish succeeds but verification times out, wait for registry
  propagation before retrying. Do not republish the same version.
- If a published version is broken, publish a new patch and move `latest` to it.
  Moving a tag back to an older version is allowed as an emergency action; record
  it in `STATUS.md`.

## 11. Commands for verification

```bash
npm view cloudroom-npx version dist-tags --json
npm view cloudroom-npx@latest version
npm view cloudroom-npx@nightly version
npx --yes cloudroom-npx@latest
npx --yes cloudroom-npx@nightly
```

The first three commands are safe. The last two start the app; run them in a
clean temp directory so the npm cache does not hide an install problem.

## 12. First release checklist

- [ ] T08 dry run is green and the artifact is downloadable.
- [ ] T09 publish job exists and the dry-run path is unchanged.
- [ ] T10 nightly derivation is tested.
- [ ] T11 WSL2 artifact test passes.
- [ ] T12 OpenCode completes one turn.
- [ ] T13 no Cloudroom login is required.
- [ ] T14 memory numbers are recorded.
- [ ] T15 npm 12 behavior is documented.
- [ ] T16 README is accurate.
- [ ] User approves the first publish.
- [ ] `release.json` is `0.1.0`.
- [ ] CI publishes the exact tested tarball with `latest`.
- [ ] `npm view cloudroom-npx@latest version` is `0.1.0`.
- [ ] A clean `npx cloudroom-npx@latest` starts and stops cleanly.
- [ ] T18 confirms nightly works and `latest` was not moved by nightly.
