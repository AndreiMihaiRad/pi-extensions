---
description: Review extension changes for defects without editing
argument-hint: "[package or git range]"
---
# Review extension changes

Scope: ${@:-all uncommitted changes, including untracked files}

Read-only: do not edit files. If there is nothing to review, ask for a target. Read the affected package's own rules first; if it has `.pi/prompts/review.md`, apply those criteria too.

Check in this order:

1. **Behavior**: does it do what was intended, including on errors, cancellation and empty input?
2. **Lifecycle**: does the factory only register? Are processes, timers and listeners closed on `session_shutdown`, and safe across `/reload` and session replacement?
3. **Pi API**: do event names, signatures and return values match the installed Pi docs?
4. **Modes**: does it behave deliberately in print and RPC mode, without a terminal UI?
5. **Security**: credentials or prompts in logs, shell injection, unexpected network or file access, new dependencies.
6. **Packaging**: Pi-supplied packages only in `peerDependencies` and `devDependencies`; files that Pi loads are included; README and changelog match.
7. **Tests**: would they fail if the change were reverted?

List findings by impact with file and line, trigger, consequence and fix. Separate confirmed defects from suspicions. If there are none, say so and name the coverage gaps.
