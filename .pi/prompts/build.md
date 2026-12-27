---
description: Implement one change in a package, verify it and have it reviewed
argument-hint: "<package> <change>"
---
# Implement a change

Package: $1
Change: ${@:2}

If the package or change is unclear, ask. Otherwise run through to the end without stopping for approval.

Follow "Before changing a package" in `AGENTS.md`. If the package has its own `.pi/prompts/build.md`, follow that file instead, with the change as its task and paths relative to the package.

1. Note existing uncommitted edits and keep them intact.
2. If the change relies on a Pi API you have not checked, ask `api-scout`.
3. Make a small change yourself. Hand a larger one to `extension-builder` with the goal, the relevant files and what `api-scout` found. Either way: reproduce a bug in a test before fixing it, keep the change minimal, and update the README and `CHANGELOG.md` for user-visible effects.
4. Run `npm run check -- $1` from the root.
5. If behavior changed, have `extension-reviewer` review the diff. Fix the findings you can confirm and check again. Repeat the review only if the fixes were substantial, and at most twice.

Finish with the outcome, the checks that ran, anything skipped and remaining risks.
