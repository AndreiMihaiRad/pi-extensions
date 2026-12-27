---
description: Create a new extension package, from API check to reviewed code
argument-hint: "<name> <purpose>"
---
# Create an extension

Package: $1
Purpose: ${@:2}

If the name or purpose is missing, ask. Otherwise run through to the end without stopping for approval.

1. Restate the user-visible behavior in one or two sentences.
2. Ask `api-scout` which API and example fit, and whether Pi, a setting or an existing package already provides this. If so, say that and stop.
3. Choose the smallest design that delivers the purpose. Ask the user only about choices that change behavior, permissions or dependencies.
4. Give `extension-builder` the behavior, the design and the scout's findings. It creates the package with the pi-extension skill's layout, tests its logic and wiring, and registers it in the root `.pi/settings.json` and `README.md`.
5. Run `npm run check -- $1` from the root and the skill's load check.
6. Have `extension-reviewer` review the package. Fix the findings you can confirm and check again.

Finish with what it does, how to try it (`/reload`), the checks that ran and the known limits.
