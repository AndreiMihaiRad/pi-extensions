# Working with agents

This repository is set up so that Pi can do most of the work on it. Start `pi` in the root and
describe what you want, or use a command. You don't need any of this to contribute by hand.

## Commands

| Command | Does |
| --- | --- |
| `/new-extension <name> <purpose>` | Creates a new package, from research to reviewed code |
| `/build <package> <change>` | Implements a change, checks it and reviews it |
| `/review [package or range]` | Reviews without editing anything |

For example:

```text
/build pi-session-autoname skip prompts that contain only a URL
```

## Who does what

Pi's main session makes the decisions and hands work to four subagents:

| Agent | Role | Edits files |
| --- | --- | --- |
| `librarian` | Looks things up, in the code and on the web | No |
| `designer` | Designs terminal UI, then tries it in a real terminal | No |
| `builder` | Writes the change and its tests | Yes |
| `reviewer` | Looks for defects in the result | No |

A larger change goes through these steps. Steps that don't apply are skipped:

```mermaid
flowchart LR
  A[Look up] --> B[Design] --> C[Build] --> D[Try] --> E[Review]
  E -- findings --> C
```

You can also ask for an agent by name: "ask the librarian how Pi overlays work".

There are no approval steps in between. Pi asks only when a choice changes behavior, permissions or
dependencies. It commits, releases and pushes only when you ask, except in `pi-cursor-provider`,
where commits of finished work are approved in advance.

## Before the first run

The agents use Claude and GPT models, so log in to both providers in Pi. With a Claude subscription,
they also need this package:

```bash
pi install npm:@gotgenes/pi-anthropic-auth
```

If you don't use it, remove it from the `extensions` lines in `.pi/agents/*.md`.

## Choose the models

Profiles in `.pi/model-profiles.json` say which model each agent uses. The included `hybrid` profile
lets Claude write and GPT review.

```bash
npm run models              # show the profiles; * marks the active one
npm run models -- hybrid    # switch to a profile
```

Start a new Pi session after switching.

## Change how the agents behave

| File | Controls |
| --- | --- |
| `AGENTS.md` | Shared rules and the workflow |
| `.pi/agents/` | The four subagents |
| `.pi/prompts/` | The commands above |
| `.pi/skills/pi-extension/` | What the agents know about building Pi extensions |
| `.pi/APPEND_SYSTEM.md` | When the main session draws diagrams |
| `.pi/settings.json` | Loaded extensions and active models |

The agents do not load the extensions of this repository, so a half-finished one cannot break them.
