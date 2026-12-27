# Releasing

Each package has its own version. A release is a commit and a Git tag, such as `pi-visuals-v0.2.0`.
Nothing is published to npm.

## Steps

1. Make sure the package's `CHANGELOG.md` has entries under `## [Unreleased]`.
2. Commit everything. The release needs a clean working tree.
3. Create the release from the repository root:

   ```bash
   npm run release -- pi-visuals minor
   ```

   Use `patch`, `minor`, `major` or an exact version such as `1.2.0`.
4. Push it with the command that the script prints.

The script runs the checks, dates the changelog, sets the version, then commits and tags. It never
pushes, so you can still look at the result first.

## Which version?

| Change | While at 0.x | From 1.0 |
| --- | --- | --- |
| Fix | `patch` | `patch` |
| New feature | `minor` | `minor` |
| Breaking change | `minor` | `major` |

For the first release of a new package, pass the version that is already in its `package.json`,
usually `0.1.0`.
