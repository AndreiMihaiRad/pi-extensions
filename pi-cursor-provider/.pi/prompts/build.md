---
description: Implement one task, verify, self-review and fix findings until complete or blocked
---
# Complete one task

Use the cursor-provider skill. Card ID or requested change: $ARGUMENTS

Run the whole cycle without asking whether to proceed between phases. Use existing scoped approvals; request missing permissions when needed. Standing approvals in `.pi/APPEND_SYSTEM.md` cover commits, live smoke and dogfooding; do not assume approval for pushes, publishing or catalog refreshes. Stop if the user pauses or redirects work.

## Establish scope

- Resolve the goal from the request or the contributor's single active task. Ask only if the target or a consequential decision is ambiguous.
- For a card, check `docs/KANBAN.md` and the linked task. Start only a Ready card with completed dependencies, or resume this contributor's In Progress or Review card. Respect the one-active-card rule. Move a new card to In Progress with write approval. Resume Review by checking the evidence first.
- Identify existing edits and baseline failures so they are not mistaken for this task's changes. Keep unrelated work intact. For untracked tasks, derive acceptance criteria from the request without creating a card.

## Build, verify and review

1. Implement the smallest in-scope change. Reproduce bugs offline first where feasible. Update user-facing docs for visible changes. For investigations or baselines, collect evidence without changing unrelated behavior or fixing pre-existing failures.
2. Run approved task checks, including focused regression tests and `npm run check` for shared provider changes. Compare with TEST-01 when available. Record actual results, including skipped checks and reasons. Never weaken tests to make a check pass.
3. Update the card checklist and evidence. Move to Review with evidence and immediately self-review. Read `.pi/prompts/review.md` and apply its read-only criteria to this task's full diff, new files and evidence. Inspect each acceptance criterion against the result, not just the plan. Keep findings internal until the cycle ends. A separate `/review` invocation is not needed.
4. For confirmed in-scope defects or missing coverage, return the card to In Progress, fix the cause and repeat from step 2. Review the complete updated result after each fix. Do not expand scope to unrelated findings. Stop after three repair rounds or sooner if the same issue persists without progress.

## Finish or hand off

- Only finish when acceptance criteria are evidenced, required checks have the expected outcomes and no in-scope defects remain. For cards, record date, result, verification, skips with reasons and change reference if available. Commit the finished card. Move to Done and recheck dependencies without starting another task. If independent review is required, leave the card in Review for that reviewer.
- If blocked, preserve progress and record the blocker, required input and resolver on the board when authorized. Never treat missing verification as success. Ask only for the specific action needed to resume.
- Give one concise handoff: outcome, checks, self-review findings fixed, unresolved risks and final status.
