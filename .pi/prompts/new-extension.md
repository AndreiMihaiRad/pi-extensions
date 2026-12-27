---
description: Create a new extension package, from lookup to reviewed code
argument-hint: "<name> <purpose>"
---
# Create an extension

Package: $1
Purpose: ${@:2}

If the name or purpose is missing, ask. Otherwise run through to the end, asking only about choices that change behavior, permissions or dependencies.

Follow "Workflow" in `AGENTS.md`, with these additions:

- **Look up**: also ask whether Pi, a setting or an existing package already does this. If so, say that and stop.
- **Build**: the first stage is the smallest version that is useful on its own. The builder uses the pi-extension skill's package layout and registers the package in the root `.pi/settings.json` and `README.md`.
- **Try**: include the skill's load check, even without a UI.

Finish with what it does, how to try it (restart Pi at the root), the checks that ran and the known limits.
