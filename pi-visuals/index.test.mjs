import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call, childAt, childFile, editTurn, KEY, keys, paint, patch, reply, result, tui, user } from "./helpers.test-util.mjs";
import visuals from "./index.ts";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(t, mode = "tui") {
  const handlers = {};
  const bus = new EventEmitter();
  const state = { branch: [], notes: [], panes: [], usage: { tokens: 90, contextWindow: 100, percent: 90 } };
  const pi = {
    on: (name, handler) => ((handlers[name] ??= []).push(handler), () => {}),
    events: { emit: (name, data) => void bus.emit(name, data), on: (name, handler) => (bus.on(name, handler), () => bus.off(name, handler)) },
    getSettings: () => ({}),
    registerCommand: (name, command) => (state[name] = command),
    registerMarkdownTransformer: (transform, options) => Object.assign(state, { transform, options }),
  };
  const ctx = {
    mode,
    hasUI: mode !== "print",
    cwd: "/w",
    sessionManager: { getBranch: () => state.branch },
    getContextUsage: () => state.usage,
    ui: {
      notify: (text, type) => state.notes.push([text, type]),
      custom: (factory) => new Promise((done) => state.panes.push(factory(tui(), paint, keys, done))),
    },
  };
  visuals(pi);
  const fire = (name, event = {}) => { for (const handler of handlers[name] ?? []) assert.equal(handler(event, ctx), undefined); };
  t.after(() => fire("session_shutdown"));
  return { ...state, state, bus, fire, open: (args = "") => state.visuals.handler(args, ctx), shown: () => state.panes.at(-1).render(90).join("\n") };
}

test("the transformer draws finished replies only", (t) => {
  const { transform, options } = setup(t);
  const markdown = '```viz\n{"type":"matrix","rows":[[1,2]]}\n```';
  assert.deepEqual(options, { messageTypes: ["assistant"] });
  assert.equal(transform(markdown, { isStreaming: true, availableWidth: 80 }), markdown);
  assert.match(transform(markdown, { isStreaming: false, availableWidth: 80 }), /│ 1 │ 2 │/);
  // Two columns go to the code block indent.
  assert.match(transform(markdown, { isStreaming: false, availableWidth: 10 }), /text\n1 {2}2\n/);
});

test("live events reach the open viewer", async (t) => {
  const { fire, bus, open, shown, state } = setup(t);
  fire("session_start");
  bus.on("subagents:rpc:v1:request", ({ requestId }) => {
    bus.emit(`subagents:rpc:v1:reply:${requestId}`, { success: true, data: { asyncSnapshot: { version: 1, runs: [{ id: "r", kind: "subagent", label: "x", agent: "builder", state: "running", startedAt: 1000 }] } } });
  });
  fire("tool_execution_start", { toolCallId: "1", toolName: "bash", args: { command: "npm test" } });
  const closed = open("checks");
  assert.match(shown(), /npm test[\s\S]*pending/);
  fire("tool_execution_update", { toolCallId: "1", toolName: "bash", partialResult: { content: [{ type: "text", text: "hello" }] } });
  await wait(300);
  assert.match(shown(), /running[\s\S]*hello/);
  fire("tool_result", { toolCallId: "1", toolName: "bash", input: {}, isError: true, structuredContent: { exit_code: 1 } });
  fire("tool_execution_end", { toolCallId: "1", toolName: "bash", isError: true, durationMs: 100, result: { content: [] } });
  await wait(300);
  assert.match(shown(), /failed · exit 1/);
  state.panes[0].handleInput(KEY.tab);
  state.panes[0].handleInput(KEY.tab);
  state.panes[0].handleInput(KEY.tab);
  assert.match(shown(), /builder +running/);
  fire("session_shutdown");
  await closed;
  assert.equal(bus.eventNames().filter((name) => name !== "subagents:rpc:v1:request").length, 0);
});

test("changes and diagrams come from the active branch", (t) => {
  const { fire, open, shown, state } = setup(t);
  fire("session_start");
  state.branch = [user("do it"), call("1", "edit", { path: "x.ts" }), result("1", "edit", { patch: patch(2, 1) }), reply("```mermaid\ngraph LR\nA-->B\n```")];
  void open("changes");
  assert.match(shown(), /do it[\s\S]*x\.ts {2}\+2 -1/);
  state.panes[0].handleInput(KEY.tab);
  assert.match(shown(), /mermaid preview[\s\S]*A ├───▶│ B/);
});

/** Child reads are asynchronous and the pane refresh is coalesced. */
async function until(shown, pattern) {
  for (let i = 0; i < 200 && !pattern.test(shown()); i++) await wait(10);
  assert.match(shown(), pattern);
}

async function childDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-visuals-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const complete = (runId, sessionPath, second) => ({
  id: runId, runId, agent: "builder", mode: "single", state: "complete", success: true, timestamp: childAt(second),
  results: [{ agent: "builder", status: "completed", success: true, index: 0, sessionFile: sessionPath, sessionPath }],
});

test("finished subagents' edits appear in Changes and Context, apart from the prompts", async (t) => {
  const dir = await childDir(t);
  const { fire, bus, open, shown, state } = setup(t);
  fire("session_start");
  state.branch = [
    { ...user("do it"), timestamp: new Date(childAt(1)).toISOString() },
    call("1", "edit", { path: "x.ts" }),
    result("1", "edit", { patch: patch(2, 1) }),
  ];
  bus.emit("subagent:async-started", { id: "a", agent: "builder", mode: "single" });
  void open("changes");
  assert.match(shown(), /builder running, edits are read when it finishes[\s\S]*1\/1 do it/);
  const first = await childFile(dir, "first", "/w", editTurn("1", "/w/one.ts", patch(4, 0)));
  bus.emit("subagent:async-complete", complete("a", first, 30));
  await until(shown, /2\/2 builder · subagent, done [\s\S]*one\.ts {2}\+4 -0/);
  assert.doesNotMatch(shown(), /running/);

  // A second builder, this time in the foreground: both are numbered as in Agents.
  const second = await childFile(dir, "second", "/w", editTurn("1", "two.ts", patch(1, 0)));
  fire("tool_execution_start", { toolCallId: "s", toolName: "subagent" });
  bus.emit("task:subagent:lifecycle", { id: "b", status: "started", agent: "builder", mode: "foreground" });
  bus.emit("task:subagent:lifecycle", { id: "b", status: "completed", agent: "builder", mode: "foreground" });
  fire("tool_execution_end", { toolCallId: "s", toolName: "subagent", isError: false, result: { details: { mode: "single", runId: "b", results: [{ agent: "builder", index: 0, exitCode: 0, sessionFile: second }] } } });
  await until(shown, /3\/3 builder #2 · subagent, done [\s\S]*two\.ts/);
  state.panes[0].handleInput(KEY.left);
  assert.match(shown(), /2\/3 builder #1 · subagent, done /);
  // Diagrams, Agents, then round to Context.
  state.panes[0].handleInput(KEY.tab);
  state.panes[0].handleInput(KEY.tab);
  state.panes[0].handleInput(KEY.tab);
  assert.match(shown(), /Changes +1 file \+2 -1 in the latest edited prompt[\s\S]*builder #2 1 file \+1 -0 \(separate\)/);
});

// A failed or interrupted foreground call ends with empty details; only its updates name the children.
const lifecycle = (bus, id, status, extra = {}) => bus.emit("task:subagent:lifecycle", { id, status, agent: "builder", mode: "foreground", ...extra });
const singleUpdate = (runId, sessionFile, status, snapshot = {}) => ({
  toolCallId: "s", toolName: "subagent",
  partialResult: { details: { mode: "single", runId, results: [{ agent: "builder", index: 0, exitCode: 0, ...snapshot }], progress: [{ index: 0, agent: "builder", sessionFile, status }] } },
});
const failedEnd = (toolCallId) => ({ toolCallId, toolName: "subagent", isError: true, result: { content: [{ type: "text", text: "failed" }], details: {} } });

for (const [name, lastStatus, lifecycleStatus, shownStatus] of [
  ["a failed single run", "failed", "failed", "failed"],
  ["an interrupted single run", "running", "aborted", "stopped"],
]) {
  test(`the edits of ${name} are read from its last update`, async (t) => {
    const dir = await childDir(t);
    const { fire, bus, open, shown } = setup(t);
    fire("session_start");
    const file = await childFile(dir, "one", "/w", editTurn("1", "one.ts", patch(1, 0)));
    fire("tool_execution_start", { toolCallId: "s", toolName: "subagent" });
    lifecycle(bus, "a", "started");
    fire("tool_execution_update", singleUpdate("a", file, "running"));
    if (lastStatus !== "running") fire("tool_execution_update", singleUpdate("a", file, lastStatus, { exitCode: 1 }));
    lifecycle(bus, "a", lifecycleStatus);
    fire("tool_execution_end", failedEnd("s"));
    void open("changes");
    await until(shown, new RegExp(`1/1 builder · subagent, ${shownStatus} [\\s\\S]*one\\.ts {2}\\+1 -0`));
  });
}

test("a detached run's edits are read when it finishes, not when its call ends", async (t) => {
  const dir = await childDir(t);
  const { fire, bus, open, shown } = setup(t);
  fire("session_start");
  const file = await childFile(dir, "one", "/w", editTurn("1", "one.ts", patch(1, 0)));
  fire("tool_execution_start", { toolCallId: "s", toolName: "subagent" });
  lifecycle(bus, "a", "started");
  fire("tool_execution_update", singleUpdate("a", file, "running"));
  const details = { mode: "single", runId: "a", results: [{ agent: "builder", index: 0, exitCode: 0, detached: true, sessionFile: file }] };
  fire("tool_execution_end", { toolCallId: "s", toolName: "subagent", isError: false, result: { content: [], details } });
  void open("changes");
  await wait(50);
  assert.match(shown(), /No edits recorded/);
  lifecycle(bus, "a", "completed");
  const done = { id: "a:0", runId: "a", source: "foreground", mode: "single", agent: "builder", success: true, state: "complete", timestamp: Date.now(), sessionFile: file, taskIndex: 0 };
  bus.emit("subagent:foreground-complete", done);
  bus.emit("subagent:foreground-complete", done);
  await until(shown, /1\/1 builder · subagent, done [\s\S]*one\.ts {2}\+1 -0/);
});

test("parallel tasks with a failure keep every finished child's edits and settle the workflow", async (t) => {
  const dir = await childDir(t);
  const { fire, bus, open, shown, state } = setup(t);
  fire("session_start");
  const files = {};
  for (const key of ["ok", "bad", "cut", "away"]) files[key] = await childFile(dir, key, "/w", editTurn("1", `${key}.ts`, patch(1, 0)));
  const update = (states) => ({
    toolCallId: "w", toolName: "subagent",
    partialResult: { details: { mode: "workflow", runId: "wf", results: [], workflowChildren: {
      version: 1, parentToolCallId: "w", workflowRunId: "wf", inventoryComplete: false, workflowState: "running",
      children: Object.entries(states).map(([childId, childState]) => ({ childId, state: childState, runId: childId, agent: "builder", sessionFile: files[childId] })),
    } } },
  });
  fire("tool_execution_start", { toolCallId: "w", toolName: "subagent" });
  for (const id of ["ok", "bad"]) lifecycle(bus, id, "started", { parentWorkflowRunId: "wf", workflowKey: id });
  fire("tool_execution_update", update({ ok: "running", bad: "running", cut: "running", away: "running" }));
  lifecycle(bus, "ok", "completed", { parentWorkflowRunId: "wf", workflowKey: "ok" });
  lifecycle(bus, "bad", "failed", { parentWorkflowRunId: "wf", workflowKey: "bad" });
  fire("tool_execution_update", update({ ok: "completed", bad: "failed", cut: "running", away: "detached" }));
  fire("tool_execution_end", failedEnd("w"));
  void open("changes");
  await until(shown, /3\/3 builder #3 · subagent, stopped [\s\S]*cut\.ts/);
  state.panes[0].handleInput(KEY.left);
  assert.match(shown(), /2\/3 builder #2 · subagent, failed [\s\S]*bad\.ts/);
  state.panes[0].handleInput(KEY.left);
  assert.match(shown(), /1\/3 builder #1 · subagent, done [\s\S]*ok\.ts/);
  // Diagrams, then Agents.
  state.panes[0].handleInput(KEY.tab);
  state.panes[0].handleInput(KEY.tab);
  assert.match(shown(), /workflow +failed/);
  // The detached child runs on.
  assert.match(shown(), /builder #4 +running/);

  // The update is dropped with its call.
  fire("tool_execution_end", failedEnd("w"));
  await wait(50);
  // Context, Checks, then back to Changes, where the first entry is still picked.
  state.panes[0].handleInput(KEY.tab);
  state.panes[0].handleInput(KEY.tab);
  state.panes[0].handleInput(KEY.tab);
  assert.match(shown(), /1\/3 builder #1 /);
});

test("a new session starts without child entries, and ignores reads of the old one", async (t) => {
  const dir = await childDir(t);
  const { fire, bus, open, shown } = setup(t);
  const file = await childFile(dir, "one", "/w", editTurn("1", "one.ts", patch(1, 0)));
  fire("session_start");
  bus.emit("subagent:async-complete", complete("a", file, 30));
  fire("session_shutdown");
  fire("session_start");
  await wait(50);
  void open("changes");
  assert.match(shown(), /No edits recorded/);
  assert.doesNotMatch(shown(), /one\.ts/);
});

test("outside the terminal interface the command degrades and nothing is observed", async (t) => {
  const rpc = setup(t, "rpc");
  rpc.fire("session_start");
  assert.equal(rpc.bus.eventNames().length, 0);
  await rpc.open();
  await rpc.open("checks");
  await rpc.open("nope");
  assert.deepEqual(rpc.notes.map(([, type]) => type), ["warning", "warning", "warning"]);
  assert.match(rpc.notes[0][0], /90\.0%\) high/);
  assert.match(rpc.notes[2][0], /Usage/);
  const print = setup(t, "print");
  await print.open();
  assert.equal(print.notes.length + print.panes.length, 0);
});

test("completions stop once a view is typed in full, so Enter runs the command", (t) => {
  const { state } = setup(t);
  assert.deepEqual(state.visuals.getArgumentCompletions("ch").map((item) => item.value), ["checks", "changes"]);
  assert.equal(state.visuals.getArgumentCompletions("checks"), null);
});

test("malformed events never throw", (t) => {
  const { fire, bus } = setup(t);
  fire("session_start");
  for (const name of ["tool_execution_start", "tool_execution_update", "tool_execution_end"]) fire(name, { toolCallId: "x", toolName: "bash" });
  fire("tool_result", { toolCallId: "x", toolName: "edit" });
  for (const name of ["subagent:async-started", "subagent:async-complete", "subagent:child-status", "task:subagent:lifecycle"]) bus.emit(name, null);
});
