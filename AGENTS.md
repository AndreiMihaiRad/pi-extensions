# pi-extensions

Monorepo of independent [Pi](https://pi.dev) extensions. Each top-level directory with a
`package.json` is one Pi package, with its own dependencies, lockfile, version, changelog and
tests. There are no npm workspaces: run npm inside the package. `README.md` lists the packages.

Pi loads this file for sessions at the root and inside any package. `.pi/` is read only from the
directory where Pi starts, so package sessions use the package's own `.pi/`, not the root one.

## Before changing a package

Read what exists of these; package rules win over this file inside that package:

1. `<package>/.pi/APPEND_SYSTEM.md`: standing decisions, including what is pre-approved.
2. `<package>/.pi/skills/*/SKILL.md`: code and test map.
3. `<package>/README.md`: user-visible behavior.

For Pi API questions and new packages, use the root skill `.pi/skills/pi-extension/SKILL.md`.

## Subagents

Root sessions have `api-scout` (Pi API questions), `extension-builder` (one change in one package)
and `extension-reviewer` (after a behavior change). Prefer them to the generic `scout`, `worker`
and `reviewer`. Do small edits directly. Run only one builder per package at a time, and only one
that creates a package, since that edits root files.

## Rules

- Keep a change inside one package. Packages never import from each other.
- Check with `npm run check` in the package. From the root, `npm run check -- <package>` also
  validates the repository layout; without a name it covers every package.
- Report the checks that actually ran, and name the ones you skipped.
- A user-visible change gets a line under `## [Unreleased]` in the package's `CHANGELOG.md`.
- Release only when asked, with `npm run release -- <package> <version>` (tag `<package>-vX.Y.Z`).
  Never push or publish without being asked. Commit only when asked, or when the package's own
  rules pre-approve it.
- Never put credentials, raw prompts or private logs in fixtures, docs or output.
- Do not edit `~/.pi/agent/` (personal settings, auth, extensions) unless asked.
- Extensions run with full user permissions. Treat new dependencies and shell or network access as
  decisions to raise, not details.
