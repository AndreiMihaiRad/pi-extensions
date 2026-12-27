# pi-extensions

Extensions for the [Pi](https://pi.dev) coding agent. Each directory is a self-contained Pi package.

| Package | Purpose |
| --- | --- |
| [pi-compact-tools](pi-compact-tools/README.md) | One line per built-in tool call, output on demand |
| [pi-cursor-provider](pi-cursor-provider/README.md) | Cursor models through OAuth and a local OpenAI-compatible proxy |
| [pi-session-autoname](pi-session-autoname/README.md) | Session names from the first prompt |
| [pi-subscription-usage](pi-subscription-usage/README.md) | Floating panel with subscription usage and balances |
| [pi-visuals](pi-visuals/README.md) | Inline `viz` diagrams and a viewer for checks, edits, diagrams and subagents |

## Setup

Requires Node 22.19 or newer and Pi.

```bash
npm run setup    # npm ci in every package
npm run check    # layout checks, then each package's own check
pi               # start at the root; approve project trust when asked
```

`npm run setup -- <package>` and `npm run check -- <package>` limit the work to one package.

To use an extension in your other projects, install it from the checkout. Pi loads it in place:

```bash
pi install "$PWD/pi-cursor-provider"
```

## Where to start Pi

| Start in | For | You get |
| --- | --- | --- |
| Repository root | New extensions, cross-package work, repository setup | Every local extension loaded, plus the commands below |
| A package directory | Focused work on that package | The package's own `.pi/` prompts, skills and settings |

`AGENTS.md` applies in both cases. `.pi/APPEND_SYSTEM.md` applies only to root sessions, not to their
subagents: it tells the model when to draw diagrams and when to point you to `/visuals`.

Root commands:

- `/new-extension <name> <purpose>`: create a package
- `/build <package> <change>`: implement, verify and review a change
- `/review [package or range]`: read-only review

The commands follow the workflow in `AGENTS.md`: look up, design, build, try, review. A larger request
in plain language does the same. Four subagents do the work, and you can also ask for them by name:

| Agent | Does | Edits files |
| --- | --- | --- |
| `librarian` | Looks things up in this repository, the installed Pi, other packages and the web | No |
| `designer` | Designs terminal UI, and tries it in a real terminal once built | No |
| `builder` | Implements one change in one package and runs its checks | Yes |
| `reviewer` | Reviews a change it did not write | No |

They replace the built-in `scout`, `researcher`, `worker`, `delegate` and `reviewer` of pi-subagents.

There are no approval steps. Pi asks only when a choice changes behavior, permissions or
dependencies. The agents do not load the extensions in this repository, so a half-finished one
cannot break them. They load only `pi-anthropic-auth`, which Claude subscriptions need, and
`pi-web-access` for the librarian. Install the first with `pi install npm:@gotgenes/pi-anthropic-auth`,
or remove it from the `extensions` lines in `.pi/agents/*.md`.

### Models

`.pi/model-profiles.json` sets the model for the root session and for each subagent, including the
built-in `oracle`. `hybrid` is the only profile for now: Claude writes, GPT reviews.

```bash
npm run models              # list profiles; * marks the active one
npm run models -- hybrid    # write a profile to .pi/settings.json
```

Start a new Pi session after switching.

After editing an extension, run `/reload` or restart Pi.

## Release

Packages are versioned separately and tagged `<package>-vX.Y.Z`. On a clean tree, with entries under
`## [Unreleased]` in the package changelog:

```bash
npm run release -- pi-compact-tools minor    # or patch, major, or an exact version
```

This runs the package's checks, dates the changelog, sets the version, commits and creates the tag.
It never pushes; it prints the push command. For a first release, pass the version already in
`package.json`, such as `0.1.0`.

## Layout

```text
AGENTS.md                shared rules, inherited by package sessions
.pi/settings.json        local packages and development tools for root sessions
.pi/model-profiles.json  models per role
.pi/prompts/             root commands
.pi/agents/              librarian, designer, builder and reviewer
.pi/skills/              Pi extension development guide
.pi-lens.json            pi-lens: no automatic formatting or fixes
scripts/models.mjs       apply a model profile
scripts/packages.mjs     setup and check runner
scripts/release.mjs      version, changelog, commit and tag for one package
<package>/               one Pi package
```
