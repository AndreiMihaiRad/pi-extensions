# pi-extensions

Monorepo of independent [Pi](https://pi.dev) extensions. Each top-level directory with a
`package.json` is one Pi package, with its own dependencies, lockfile, version, changelog and
tests. There are no npm workspaces: run npm inside the package. `README.md` lists the packages, and
`docs/` has the guides for people.

Pi loads this file for sessions at the root and inside any package. `.pi/` is read only from the
directory where Pi starts, so package sessions use the package's own `.pi/`, not the root one.

## Before changing a package

Read what exists of these; package rules win over this file inside that package:

1. `<package>/.pi/APPEND_SYSTEM.md`: standing decisions, including what is pre-approved.
2. `<package>/.pi/skills/*/SKILL.md`: code and test map.
3. `<package>/README.md`: user-visible behavior, with details in `<package>/docs/`.

For Pi API questions and new packages, use the root skill `.pi/skills/pi-extension/SKILL.md`.

## Workflow

Root sessions have four subagents. Use them instead of the generic ones.

| Agent | Scope |
| --- | --- |
| `librarian` | Finds things out: this repository, the installed Pi, other packages, the web |
| `designer` | Terminal UI: designs it before the build, tries it in a real terminal after |
| `builder` | One change in one package, with tests. The only one that edits files |
| `reviewer` | Looks for defects in a change it did not write |

Decide who does the work before reading code. Do quick lookups yourself, and changes to at most three
source files; tests, README and changelog don't count. If you already know the exact edit, make it
instead of describing it to the builder. For anything larger, also when asked in plain language, go
through these steps and skip those that don't apply. Small changes still get steps 4 and 5:

1. **Look up.** `librarian`, for an unfamiliar API or another package's data. Run independent
   questions in parallel.
2. **Design.** `designer`, if the user will see or press something new.
3. **Build.** `builder`, with the goal and what steps 1 and 2 found. Split a large change into stages
   that each pass their checks before the next one starts. Run one builder at a time.
4. **Try.** `designer`, if there is a UI. Do this before the review, so the review covers the final code.
5. **Review.** `reviewer`, if behavior changed. Fix the findings you can confirm: small ones yourself,
   the rest by resuming the builder. Repeat only after substantial fixes, and at most twice.

You make the decisions and write the final answer. Don't redo a subagent's work; read only the lines
it cites. Subagents run in the background: with nothing else to do, end your turn instead of waiting,
and the completion notice brings the result. Read the output file it names only if the notice is cut
short.

## Rules

- Keep a change inside one package. Packages never import from each other.
- Check with `npm run check` in the package. From the root, `npm run check -- <package>` also
  validates the repository layout; without a name it covers every package.
- Report the checks that actually ran, and name the ones you skipped.
- Keep READMEs short and task-oriented; exact rules, limits and internals go in `<package>/docs/`. A
  change to the setup, commands, agents or release steps also updates the guide in `docs/`.
- A user-visible change gets a line under `## [Unreleased]` in the package's `CHANGELOG.md`.
- Release only when asked, with `npm run release -- <package> <version>` (tag `<package>-vX.Y.Z`).
  Never push or publish without being asked. Commit only when asked, or when the package's own
  rules pre-approve it.
- Type into a terminal only in the isolated tmux server from the pi-extension skill's "Live terminal
  check". The user's own tmux configuration can restore real shells into a test server.
- Never put credentials, raw prompts or private logs in fixtures, docs or output.
- Do not edit `~/.pi/agent/` (personal settings, auth, extensions) unless asked.
- Extensions run with full user permissions. Treat new dependencies and shell or network access as
  decisions to raise, not details.
