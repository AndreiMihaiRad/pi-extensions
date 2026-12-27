---
description: Create a new extension package, from API check to passing tests
argument-hint: "<name> <purpose>"
---
# Create an extension

Package: $1
Purpose: ${@:2}

Use the pi-extension skill. If the name or purpose is missing, ask.

1. Restate the user-visible behavior in one or two sentences. Check whether Pi, a setting or an existing package already provides it; if so, say that and stop.
2. Find the needed API in the installed Pi docs and the closest example. Ask only about choices that change behavior, permissions or dependencies.
3. Create the package with the skill's layout. Implement the smallest version that delivers the purpose, with tests for its logic and wiring.
4. Register it in the root `.pi/settings.json` and the `README.md` table.
5. Run `npm install` in the package, `npm run check -- $1` from the root, and the skill's load check. Fix what fails.

Finish with what it does, how to try it (`/reload`), the checks that ran and the known limits.
