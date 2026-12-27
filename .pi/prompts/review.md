---
description: Review extension changes for defects without editing
argument-hint: "[package or git range]"
---
# Review extension changes

Scope: ${@:-all uncommitted changes, including untracked files}

If there is nothing to review, ask for a target. Otherwise give `extension-reviewer` the scope and what the change is meant to do, without your opinion of it.

Check its findings against the code, then report the confirmed ones by impact, with file and line, trigger, consequence and fix. Mention any you rejected and why. Do not edit files.
