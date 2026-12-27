import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { call, KEY, keys, paint, patch, reply, result, tui, user } from "./helpers.test-util.mjs";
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
