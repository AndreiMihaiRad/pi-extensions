# Documentation

[Board and dependencies](../../KANBAN.md) · [Working agreement](../../README.md)

## DOC-01

**User guide.** The root `README.md` mixes installation and current behavior with extensive release history. Depends on CLEAN-05 and REL-04.

- [x] Prioritize local installation, login, configuration, model selection, limitations and troubleshooting. Keep upstream installation clearly distinct.
- [x] Verify defaults against `proxy.ts`, `index.ts` and `h2-bridge.mjs`. Move historical material without losing unique user guidance. Keep essential instructions accessible to package users.

**Accept:** check commands against `package.json`, links against available files and settings against runtime behavior, including zero retries and private packaging.

Completion: 2026-12-14 · **README reorganized:** requirements, local install with a separate upstream subsection, usage and discovery triggers, model selection (startup cache, 30-minute reuse, failure fallback, variant grouping, raw IDs), configuration, limitations, troubleshooting (stale-bridge warning, retry/failure semantics, slow first token, unknown exec lookup, debug timeline), then security, architecture/session state, development and credits.

The 180-line "Changes vs upstream" history and the 0.7 release-test notes moved verbatim to `docs/upstream-differences.md`. That file is added to `package.json` files so the README link resolves in archives; its internal links were retargeted. Removed the upstream npm badge, which implied this private fork is on npm.

Defaults verified against code:

- Bridge timeouts 120000/300000 and PING 15000/10000 (`h2-bridge.mjs`); stall 120000; retries 2, with `0` disabling them, per `parseRetryLimit` and REL-04; archive 20; SSE keepalive 15 s; output budget 64,000; discovery cache path, 30-minute TTL and 3 attempts.
- Newly documented parsing: the debug switch's off values; `0`/non-numeric timeout, stall and archive values fall back to defaults; `PI_CURSOR_RAW_MODELS` accepts any non-empty value; discovery runs at login, refresh and first stored-token use.
- Private packaging and `smoke:package` match CLEAN-05.

A line-by-line loss check of the old README against the new README plus the history doc left only intentional rewordings. The one lost caveat (`@mariozechner` peers) was restored. All relative links and anchors resolve, and every `npm run` command exists. `npm run check`: 629/629. Pack dry run includes the doc. Observation, not changed: negative timeout or archive values are passed through by `parseInt(...) || default`, so the README only documents positive integers. Release-specific consolidation with CHANGELOG is left to DOC-04.

## DOC-02

**Architecture accuracy.** `docs/ARCHITECTURE.md` is an initial static map; it will drift during extraction. Depends on REF-05.

- [x] Update the request path and ownership table with actual module names, lifecycle transitions and failure behavior.
- [x] Trace normal completion, retry, replacement, tool pause and disconnect from entry point to cleanup. Link tests that enforce the invariants. Do not describe planned behavior as shipped.

**Accept:** verify all named symbols and paths; each lifecycle claim has an implementation or regression test reference.

Completion: 2026-12-14 · `docs/ARCHITECTURE.md` rewritten from the code after REF-05, CLEAN-03 and TEST-04.

- **Contents:** a module table, a seven-step request path and an ownership table (owner, invariant, tests). It traces normal completion, failure classification order, streaming-only retry conditions, replacement, tool pause and resume, disconnect and stalls, and session cleanup and shutdown.
- **No planned behavior:** the intro no longer calls the document a "static map of the starting implementation", and the obsolete "these paths currently duplicate bookkeeping" note is gone.
- **Untested claim:** the stall timer has no offline test, and the document says so instead of citing one.
- **Verification:** a script checked every backticked name against the non-test sources and file paths; only the call `res.writeHead(200)` needed a manual check. It checked every quoted test name against `vitest list --json`; all match. Claims were reread against `BridgeLifecycle`, `handleChatCompletion`, `startBridge`, `writeSSEStream`, `handleNonStreamingResponse`, `classifyAttemptFailure` and `index.ts`. One draft error was fixed: the key fallback hashes the first user message only.
- No code changes.

## DOC-03

**Protocol maintenance guide.** The project lacks a repeatable schema update procedure. Depends on RPC-04 and RPC-05.

- [x] Write `docs/PROTOCOL.md` with provenance, pinned inputs, generation steps, compatibility checks, header decisions and remaining fallback mappings.
- [x] Link it from `docs/README.md`. Separate offline checks from opt-in live verification. Do not embed proprietary inputs without permission.

**Accept:** follow the guide from a clean checkout with documented prerequisites; repeat generation and verify no unexpected diff. Record any external input required.

Completion: 2026-12-14 · New `docs/PROTOCOL.md`, linked from `docs/README.md`. Sections:

- **Provenance:** source, hash, authorization, tracked files, pin, roots, generator and options.
- **Prerequisites**, naming the one external input: the pinned cursor-agent install, needed only for extraction checks.
- **Offline checks:** commands, plus the protecting tests in `exec.test.ts`, `scripts.test.ts` and `bridge.test.ts`.
- **Update procedure** for a newer cursor-agent, including mapping new exec cases from the schema, never by name.
- **Header decisions** from RPC-05.
- **Remaining fallbacks:** native-tool rejections, 22 empty typed results with the two asymmetric pairs, no guessing, and the RPC-06 field values.
- **Opt-in live verification**, kept separate from offline checks.

No proprietary input is embedded beyond the schema the maintainer authorized in RPC-02.

**Acceptance run:** a fresh `git worktree` of `fddd9a8` with `npm ci --prefer-offline` followed the guide. `proto:generate` exited 0 with no `proto/` diff; `proto:extract -- --check` passed both with the default agent path and with the documented `--agent-dir` form; `npm run check` 695/695. The worktree was removed. The documented live form `npm run test:live -- --live composer-2.5` passed (text). The guide notes the stale default model list (RPC-06).

## DOC-04

**Historical consolidation.** `CHANGELOG.md`, the root README and `PLAN.md` overlap. Depends on CLEAN-01 and DOC-01.

- [x] Keep release-specific changes in `CHANGELOG.md`, stable instructions in `README.md` and current maintenance work on the board.
- [x] Check links and unique caveats before removing duplicate prose. Do not invent dates or version assignments.

**Accept:** compare against the prior docs for lost information; verify references resolve and historical behavior is distinguished from current behavior.

Completion: 2026-12-14 · **CHANGELOG:** added an `Unreleased` section with no version or date. HEAD already contains the 0.7.1 code and entries, so it records only the user-visible working-tree changes since then, taken from completed card evidence:

- REL-01, REL-02, REL-03 and REL-05 reliability fixes;
- REL-04 zero retries; REF-07 extension debug path;
- CLEAN-04 timeline output, including the `notableCounts` → `legacyCounts` change;
- CLEAN-05 private packaging; DOC-01 README move;
- internal module splits, marked as no intended behavior change.

**History doc:** `docs/upstream-differences.md` now points to the changelog for later changes. It has **Current behavior** callouts where later work changed the described behavior: retries, termination/failure detection and debug logging.

**PLAN.md:** first given a historical banner that links to ARCHITECTURE's rationale and the board. Later on 2026-12-14 it was deleted with maintainer approval; it was never tracked by git, and its unique rationale lives in ARCHITECTURE (CLEAN-01). No CHANGELOG prose was removed: every line from HEAD is still present. Correction: the PLAN.md half of that line check was vacuous, because the file is untracked; only a banner had been prepended. DOC-01 had already moved the README history verbatim. The README stays limited to stable instructions.

All relative links and anchors in the README, CHANGELOG, PLAN and history doc resolve, and every module named in the changelog exists. `npm run check`: 633/633. `git diff --check` is clean. Pre-existing markdownlint advisories in `PLAN.md` were left unchanged.
