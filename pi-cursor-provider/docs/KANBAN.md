# Maintenance Kanban

[Guide](README.md) · [Roadmap](ROADMAP.md) · [Architecture](ARCHITECTURE.md)

Move a card between sections when its status changes. The task link holds the checklist, acceptance criteria and evidence. P0 = first priority, P1 = correctness or maintainability, P2 = scheduled improvement, P3 = optional polish. Priority does not override dependencies.

## Ready

_No cards ready._

## In Progress

_No cards in progress._

## Review

_No cards awaiting review._

## Blocked

_No blocked cards._

## Done

- [REL-07](tasks/01-reliability/README.md#rel-07) · P2 · Finished bridges are replaced without the stale warning; verified live back-to-back.
- [RPC-06](tasks/02-protocol/README.md#rpc-06) · P2 · Keep `agent_type`/`thread_id`: live text, tool and checkpoint resume identical either way; smoke defaults fixed.
- [DOC-02](tasks/06-documentation/README.md#doc-02) · P1 · Architecture rewritten from code; every symbol and test name verified.
- [TEST-04](tasks/03-testing/README.md#test-04) · P2 · `index.test.ts`/`security.test.ts` split into 5 suites + stateless `test-helpers.ts`; 710 names unchanged.
- [CLEAN-02](tasks/05-cleanup/README.md#clean-02) · P2 · Narration trimmed in `proxy.ts`/`index.ts`; internal-only `callCursorUnaryRpc` export removed.
- [CLEAN-03](tasks/05-cleanup/README.md#clean-03) · P2 · Dispatch narrows generated unions; two documented casts remain; prototype-key lookup bug fixed.
- [REF-05](tasks/04-refactoring/README.md#ref-05) · P1 · Shared attempt lifecycle for both response modes; paired matrix found and fixed a buffered 502 after a complete end frame.
- [DOC-03](tasks/06-documentation/README.md#doc-03) · P1 · `docs/PROTOCOL.md`: provenance, regeneration, compatibility checks, fallbacks; verified from a clean worktree.
- [REF-04](tasks/04-refactoring/README.md#ref-04) · P1 · Exec protocol in `tool-dispatch.ts` behind an explicit `onMcpExec` callback; bytes unchanged.
- [RPC-04](tasks/02-protocol/README.md#rpc-04) · P1 · Typed empty results for every unimplemented exec case; guessed replies removed; live smoke 6/6.
- [RPC-03](tasks/02-protocol/README.md#rpc-03) · P1 · Runtime definitions regenerated from cursor-agent 2026.12.10; wire bytes pinned and unchanged.
- [PROD-02](tasks/07-product/README.md#prod-02) · P1 · Renamed `pi-cursor-provider`, versioned 0.1.0, changelog restarted, tagged `v0.1.0`.
- [PROD-01](tasks/07-product/README.md#prod-01) · P1 · Project loads its own checkout; live reply and tool call verified.
- [RPC-02](tasks/02-protocol/README.md#rpc-02) · P1 · Reproducible extraction from pinned cursor-agent 2026.12.10 and generation with pinned buf/protoc-gen-es.
- [DOC-04](tasks/06-documentation/README.md#doc-04) · P3 · Changelog `Unreleased` added; history labeled; `PLAN.md` deleted with maintainer approval.
- [CLEAN-04](tasks/05-cleanup/README.md#clean-04) · P3 · Align timeline with emitted events
- [DOC-01](tasks/06-documentation/README.md#doc-01) · P2 · Simplify user README
- [CLEAN-05](tasks/05-cleanup/README.md#clean-05) · P2 · Private local package; publish config removed; archive smoke passes offline.
- [CLEAN-01](tasks/05-cleanup/README.md#clean-01) · P2 · Plan fully implemented and tested; rationale moved; `PLAN.md` deleted with maintainer approval.
- [REF-07](tasks/04-refactoring/README.md#ref-07) · P2 · Consolidate debug logging
- [REF-06](tasks/04-refactoring/README.md#ref-06) · P2 · Separate model discovery and pricing
- [REF-03](tasks/04-refactoring/README.md#ref-03) · P1 · Extract conversation state
- [REL-06](tasks/01-reliability/README.md#rel-06) · P2 · Keep: archived blobs stay referenced; cleanup releases the store.
- [REF-02](tasks/04-refactoring/README.md#ref-02) · P1 · Extract Connect framing
- [REF-01](tasks/04-refactoring/README.md#ref-01) · P1 · Centralize bridge ownership
- [RPC-05](tasks/02-protocol/README.md#rpc-05) · P1 · Review client version and headers
- [TEST-03](tasks/03-testing/README.md#test-03) · P1 · Add protocol compatibility fixtures
- [REL-05](tasks/01-reliability/README.md#rel-05) · P1 · Replay from the correct checkpoint
- [REL-04](tasks/01-reliability/README.md#rel-04) · P1 · Respect zero retries
- [REL-03](tasks/01-reliability/README.md#rel-03) · P0 · Detect premature stream termination
- [REL-02](tasks/01-reliability/README.md#rel-02) · P0 · Propagate HTTP failures
- [REL-01](tasks/01-reliability/README.md#rel-01) · P0 · Isolate stale bridge replacement
- [TEST-02](tasks/03-testing/README.md#test-02) · P0 · Build lifecycle regression harness
- [RPC-01](tasks/02-protocol/README.md#rpc-01) · P0 · Local audit; upstream evidence unavailable.
- [TEST-01](tasks/03-testing/README.md#test-01) · P0 · Establish offline baseline

## Backlog

_No cards in backlog._
