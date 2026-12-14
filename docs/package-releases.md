# Package releases

The React assistant, TypeScript protocol and .NET SDK share one beta version.
**Publishing is manual.** Merging a release PR runs the normal TEST deployment.
Only a separate [Publish beta packages](https://github.com/ucdavis/caes-ai/actions/workflows/publish-packages.yml)
dispatch uploads packages.

## Check the release status

Run `npm run release:status` from the repository root. It compares the three
checked-in versions with both public npm `beta` tags and the most recent NuGet
beta. When the versions match and changesets are pending, it shows the
version planned by Changesets. A major change can advance the version prefix.
A prepared version can be ahead of the registries until someone publishes it.
If the registries disagree, check the last publishing run before preparing
another release.

| Package | Install the published beta |
|---|---|
| TypeScript protocol | `npm install @ucdavis/caes-ai-protocol@beta` |
| React assistant | `npm install @ucdavis/caes-ai-assistant-react@beta` |
| .NET SDK | `dotnet add package UCDavis.CaesAi.AppSdk --version <published-beta>` |

Use the NuGet version reported by the status command for `<published-beta>`.
The SDK requires .NET 10. React, React DOM and compatible TanStack AI packages
are peers of the React assistant.

## Prepare one release PR

1. Start from current `main` on a release branch with dependencies installed.
   Compare changes since the [last successful publish](https://github.com/ucdavis/caes-ai/actions/workflows/publish-packages.yml)
   with the [pending changesets](../.changeset/README.md). Include SDK changes in
   the PR description. Keep Changesets in beta mode.
2. Run `npm run release:status`. Pass the suggested version explicitly, for
   example `npm run release:version -- 0.2.0-beta.3`. This command requires
   access to both public registries and a local `main` branch. It checks the
   previous release and the planned version before editing files, consumes
   pending changesets, synchronizes npm and NuGet, and refreshes the lockfile.
3. Review both changelogs, workspace dependencies, SDK project and lockfile.
   Run [the full check with isolated PostgreSQL](../README.md) and test the
   artifacts locally.

```sh
npm run build:packages
npm run pack:protocol
npm run pack:assistant
npm run pack:dotnet
npm run release:publish -- --dry-run
npm run release:verify -- --local
```

4. Open one PR with the version, consumer-visible changes, compatibility
   guidance and test results. Review and merge before publishing.

### If the lockfile refresh fails

The package versions and changelogs have already advanced. Fix the npm error
and retry just the lockfile refresh from the repository root.

```sh
npm install --package-lock-only --ignore-scripts --no-audit
```

Review the lockfile and resume at step 3. Running the version command again
will stop because the prepared beta has not been published.

## Publish and verify

1. On GitHub, open **Actions → Publish beta packages → Run workflow**.
   Choose `main`, registry `all`, and npm authentication `trusted`. Enter the
   exact checked-in version from the reviewed release. Confirm the intended
   commit is still at the tip of `main` before dispatching.
2. The [workflow](../.github/workflows/publish-packages.yml) runs CI, checks the
   requested version against all three packages and retains the built files.
   It publishes protocol before React with the npm `beta` tag, then pushes NuGet.
3. The read-only verification job waits for registry indexing, checks both npm
   tags and the NuGet version, installs into temporary projects, exercises the
   JavaScript exports and builds a .NET consumer. To repeat this check from the
   release commit, run `npm run release:verify`.
4. Confirm verification succeeded. Upgrade consuming applications in separate
   PRs and test them against the appropriate server deployment.

## Recover a partial release

If verification alone fails, check registry indexing and rerun the failed job.
If an upload failed, retry the same commit and version. Use **Re-run failed jobs**
on the original run if `main` has advanced. When the release commit is still
current, the `npm` and `nuget` choices let you retry only the affected registry.
Verification always checks all three packages.

Published versions are immutable. The npm script skips matching tarballs and
stops on an integrity mismatch. NuGet uses `--skip-duplicate`. Investigate a
mismatch before proceeding. Each workflow attempt retains its own artifacts.

## One-time registry setup

The beta packages already exist. Use the following setup notes only when
re-establishing publishing or adding new packages.

### First npm publish

npm requires a package to exist before a trusted publisher can be configured.
An account with publishing access to the `@ucdavis` scope must authorize the first
versions. Create a short-lived granular token on npm with package read/write
access to the `@ucdavis` scope and publishing 2FA bypass. Store it as the GitHub
Actions secret `NPM_BOOTSTRAP_TOKEN`, then select `bootstrap` for `npm_auth` when
dispatching the publishing workflow. No local npm login is needed.

The workflow publishes the protocol before the React package and sets `beta`
explicitly. After the first publish, configure the trusted publishers below,
revoke the bootstrap token and remove its GitHub secret. Subsequent runs use the
default `trusted` authentication option.

### Configure trusted publishing

The workflow is `.github/workflows/publish-packages.yml`. It runs only from `main`
and uses the GitHub environment `package-publishing`.

For each npm package, add a GitHub Actions trusted publisher in its npm settings:

- Organization/user: `ucdavis`
- Repository: `caes-ai`
- Workflow filename: `publish-packages.yml`
- Environment: `package-publishing`

On NuGet.org, create a GitHub Actions trusted publishing policy with the same
repository, workflow filename and environment. Choose the intended package owner
(your account or the team's organization). Scope it to `UCDavis.CaesAi.AppSdk`,
allowing both new packages and new versions. Set the GitHub repository or
environment variable `NUGET_USER` to the personal NuGet username that created the
policy. This login is distinct from the package owner: CAES AI's package owner is
`ucdotnetadmin`. Supplying the organization/package owner as the login can fail
with "No matching trust policy owned by user". NuGet trusted publishing can create
the first package; no initial API key is required.

These connections let GitHub obtain short-lived publishing credentials. npm also
attaches provenance when publishing from this workflow. Neither registry needs a
long-lived publishing token stored in GitHub.

References: [npm trusted publishers](https://docs.npmjs.com/trusted-publishers/),
[npm trust prerequisites](https://docs.npmjs.com/cli/v11/commands/npm-trust/), and
[NuGet trusted publishing](https://learn.microsoft.com/en-us/nuget/nuget-org/trusted-publishing).
