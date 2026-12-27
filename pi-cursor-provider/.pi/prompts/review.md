---
description: Review provider changes for regressions without editing
---
# Review provider work

Use the cursor-provider skill. Card ID or review scope: $ARGUMENTS

For a card, follow its link from `docs/KANBAN.md`. Compare each acceptance criterion with the change and recorded evidence. Flag gaps, skipped checks and scope drift. For an investigation, review the evidence even if there is no code diff.

Without an explicit target, review staged and unstaged changes. If both are empty, ask for a target. Do not edit files.

Trace changed behavior across the affected boundaries. For streaming, check for duplicated output on retry, lost checkpoints, silent failures, and cleanup after cancellation. For model changes, compare advertised capabilities with actual routing. Check whether offline tests exercise the changed behavior.

Lead with concrete findings ordered by impact. Include file and line, trigger, consequence, and a suggested regression test. If none, say so and identify any coverage gaps.
