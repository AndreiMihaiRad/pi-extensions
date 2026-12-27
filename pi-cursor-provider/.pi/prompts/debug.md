---
description: Trace a provider symptom to the first failing boundary
---
# Diagnose a provider issue

Use the cursor-provider skill. Card ID or symptom: $ARGUMENTS

For a card, follow its link from `docs/KANBAN.md`. Use the acceptance criteria to define expected behavior. Treat the reported cause as a hypothesis and report counterexamples. Leave the board and checklist unchanged.

Establish expected versus observed behavior. If needed, ask for a minimal synthetic example and a redacted error. Distinguish first turns, tool continuations, and turns after compaction when relevant.

Trace the event from Pi through the proxy and bridge, then back to the caller. Find the first mismatch using source, existing offline tests, or sanitized evidence. Separate confirmed observations from hypotheses. Do not initiate live requests.

Return the likely cause, supporting evidence, and the smallest check that would confirm or disprove it. Diagnose only unless a fix was requested.
