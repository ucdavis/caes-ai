# Changesets

Run `npm run changeset` with a public npm package change. Select the affected
package and describe the impact on consumers. The two npm packages form a fixed
group, so a change to either advances both. For an SDK-only release, add a patch
note to the protocol package explaining that its version follows the SDK and
describe the SDK change in the release PR. Server-only changes need no note.

Leave prerelease mode enabled during beta. The [release guide](../docs/package-releases.md)
covers checking registry status, preparing all three versions and publishing
manually. Use the repository prep command so NuGet and the lockfile stay in sync.
