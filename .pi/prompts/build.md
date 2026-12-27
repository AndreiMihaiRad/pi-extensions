---
description: Implement one change in a package, verify it and have it reviewed
argument-hint: "<package> <change>"
---
# Implement a change

Package: $1
Change: ${@:2}

If the package or change is unclear, ask. Otherwise run through to the end without stopping for approval.

If the package has its own `.pi/prompts/build.md`, follow that file, with the change as its task and paths relative to the package. If not, follow "Workflow" in `AGENTS.md`.

Finish with the outcome, the checks that ran, anything skipped and remaining risks.
