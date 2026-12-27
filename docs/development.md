# Development

## The repository in one minute

```text
pi-extensions/
├── pi-*/        one independent extension per folder
├── docs/        the guides you are reading
├── scripts/     setup, check, release and model profiles
├── .pi/         Pi settings, commands and agents for this repository
└── AGENTS.md    rules for coding agents
```

Every extension is a complete package, with its own dependencies, version, changelog and tests.
Packages never import from each other, so you can change one without thinking about the rest.

There is no build step: Pi runs the TypeScript directly.

## The loop

1. **Set up** once with `npm run setup`.
2. **Start Pi** in the repository root. It loads every extension from your working copy. Approve
   project trust when asked.
3. **Edit** an extension.
4. **Try it.** Run `/reload`, or restart Pi. `pi-cursor-provider` always needs a restart.
5. **Check it** with `npm run check -- <package>`.
6. **Write it down.** If users will notice the change, add a line under `## [Unreleased]` in the
   package's `CHANGELOG.md`, and update its README.

## Commands

Run these in the repository root:

| Command | Does |
| --- | --- |
| `npm run setup` | Installs the dependencies of every package |
| `npm run check` | Checks the repository layout, then type-checks and tests every package |
| `npm run check -- pi-visuals` | The same, for one package |
| `npm run models` | Shows which models the agents use |
| `npm run release -- <package> <version>` | [Creates a release](releasing.md) |

Inside a package, `npm test` and `npm run typecheck` run a single step.

## Where to start Pi

| Start in | Good for |
| --- | --- |
| The repository root | Most work. All extensions are loaded, and the [agent commands](working-with-agents.md) are available |
| `pi-cursor-provider/` | Focused work on the provider, which has its own commands and settings |

## Try one extension on its own

To rule out interference from other extensions:

```bash
pi --no-extensions -e ./pi-visuals
```

## House rules

- Keep a change inside one package.
- Discuss new dependencies, and new shell or network access, before adding them.
- Never commit credentials, real prompts or private logs, not even in test data.

## Go deeper

Some packages explain their internals:

- [pi-cursor-provider](../pi-cursor-provider/docs/README.md): architecture, protocol and task board
- [pi-subscription-usage](../pi-subscription-usage/docs/internals.md): refresh schedule and design, and
  [how to add a provider](../pi-subscription-usage/docs/providers.md#adding-a-provider)
- [pi-visuals](../pi-visuals/docs/details.md): exact behavior and limits of each view
