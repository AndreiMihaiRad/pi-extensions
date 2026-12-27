---
description: Implement one change in a package, verify it and self-review
argument-hint: "<package> <change>"
---
# Implement a change

Package: $1
Change: ${@:2}

If the package or change is unclear, ask. Follow "Before changing a package" in `AGENTS.md`. If the package has its own `.pi/prompts/build.md`, follow that file instead, with the change as its task and paths relative to the package.

1. Note existing uncommitted edits and keep them intact.
2. For a bug, find the cause and reproduce it in a test before fixing it.
3. Make the smallest change that solves it. Update the README and `CHANGELOG.md` for user-visible effects.
4. Run focused tests while working, then `npm run check -- $1` from the root.
5. Review the full diff against the criteria in `.pi/prompts/review.md`. Fix confirmed problems and check again. After three rounds without convergence, stop and report.

Finish with the outcome, the checks that ran, anything skipped and remaining risks.
