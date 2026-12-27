import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentRuns, timeAxis, timeline } from "./agents.ts";
import { changeBar, collectChanges, countPatch, ObservedEdits, toEdit } from "./changes.ts";
import { describeUsage } from "./context.ts";
import { collectDiagrams } from "./diagrams.ts";
import { call, patch, reply, result, user } from "./helpers.test-util.mjs";
import { fitMermaid, turnFlowchart } from "./mermaid.ts";
import { CheckRuns, formatDuration } from "./runs.ts";

const usage = (percent) => describeUsage({ tokens: percent * 1000, contextWindow: 100000, percent });

test("usage: the threshold is never reached by rounding", () => {
  assert.match(usage(46).text, /~46,000 \/ 100,000 \(46\.0%\)$/);
  assert.match(usage(79.99).text, /\(<80%\)$/);
  assert.equal(usage(79.99).high, false);
  assert.match(usage(80).text, /\(80\.0%\) high$/);
  for (const missing of [undefined, { tokens: null, contextWindow: 1, percent: null }]) {
    assert.deepEqual(describeUsage(missing), { text: "Context estimate unavailable", high: false });
  }
});

const output = (text) => ({ content: [{ type: "text", text }] });

test("runs: interleaved calls keep their own snapshots and refuse late updates", () => {
  const runs = new CheckRuns();
  runs.start("a", "make", 0);
  runs.start("b", "test", 1, "script");
  runs.update("a", output("one"));
  runs.update("b", output("x"));
  runs.update("a", output("one\ntwo"));
  runs.result("a", { exit_code: 2, wall_time_seconds: 1, truncated: true });
  runs.end("a", { isError: true, durationMs: 1200, result: output("final") });
  runs.update("a", output("late"));
  runs.end("a", { isError: false, durationMs: 1 });
  const [a, b] = runs.list();
  assert.deepEqual([a.status, a.exitCode, a.truncated, a.text, a.durationMs], ["failed", 2, true, "final", 1200]);
  assert.deepEqual([b.status, b.text, b.parentId], ["running", "x", "script"]);
});

test("runs: a blocked call did not run, and no exit code is invented", () => {
  const runs = new CheckRuns();
  runs.start("a", "rm", 0);
  runs.end("a", { isError: true, result: output("blocked") });
  runs.start("b", "x", 0);
  runs.result("b", { exit_code: "0" });
  runs.end("b", { isError: true, durationMs: 5 });
  assert.deepEqual(runs.list().map((run) => [run.status, run.exitCode]), [["not run", undefined], ["failed", undefined]]);
});

test("runs: history and text are bounded, running calls stay", () => {
  const runs = new CheckRuns();
  runs.start("live", "x", 0);
  for (let i = 0; i < 80; i++) {
    runs.start(`r${i}`, "x", 0);
    runs.end(`r${i}`, { isError: false, durationMs: 1, result: output("y".repeat(100_000)) });
  }
  const list = runs.list();
  // The 50 latest, plus the older one that still runs.
  assert.equal(list.length, 51);
  assert.equal(list[0].id, "live");
  assert.equal(list.at(-1).text.length, 64 * 1024);
  assert.equal(list.at(-1).truncated, true);
});

test("durations", () => {
  assert.deepEqual([1234, 59_999, 252_000, 3_720_000].map(formatDuration), ["1.2s", "59s", "4m12s", "1h02m"]);
});

test("patches: counts follow the hunk lengths, not the look of a line", () => {
  assert.deepEqual(countPatch("--- f\n+++ f\n@@ -1,4 +1,5 @@\n a\n--- x\n+++ y\n+z\n b\n c\n"), { added: 2, removed: 1 });
  assert.deepEqual(countPatch("@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n@@ -9,0 +9 @@\n+c\n"), { added: 2, removed: 1 });
  assert.deepEqual(countPatch("garbage\n+x"), { added: 0, removed: 0 });
});

test("change bars scale to eight cells and split between the signs", () => {
  assert.deepEqual(changeBar({ added: 12, removed: 4 }, 16), { plus: 6, minus: 2 });
  assert.deepEqual(changeBar({ added: 4, removed: 0 }, 16), { plus: 2, minus: 0 });
  assert.deepEqual(changeBar({ added: 1, removed: 0 }, 1000), { plus: 1, minus: 0 });
  assert.deepEqual(changeBar({ added: 0, removed: 0 }, 16), { plus: 0, minus: 0 });
});

test("changes: grouped by prompt and file, churn counted twice, failures and other tools skipped", () => {
  const branch = [
    user("first"),
    call("1", "edit", { path: "a.ts" }), result("1", "edit", { patch: patch(2, 1) }),
    call("2", "edit", { path: "./a.ts" }), result("2", "edit", { patch: patch(1, 2) }),
    call("3", "edit", { path: "b.ts" }), result("3", "edit", { patch: patch(9, 9) }, true),
    call("4", "write", { path: "c.ts" }), result("4", "write", undefined),
    user("nothing"),
    user("second"),
    call("5", "edit", { path: "d.ts" }), result("5", "edit", { patch: patch(1, 0) }),
  ];
  const [first, second, ...rest] = collectChanges(branch, new ObservedEdits(), "/w");
  assert.equal(rest.length, 0);
  assert.deepEqual([first.prompt, first.added, first.removed], ["first", 3, 3]);
  assert.deepEqual(first.files.map((file) => [file.path, file.patches.length]), [["a.ts", 2]]);
  assert.equal(second.files[0].path, "d.ts");
});

test("changes: nested edits count under the outer call, once, and the effective path wins", () => {
  const observed = new ObservedEdits();
  observed.started("p/1", "p");
  observed.finished("p/1/1", "p/1", toEdit("n.ts", patch(1, 0)));
  observed.finished("p/2", "p", toEdit("m.ts", patch(2, 0)));
  observed.finished("e", undefined, toEdit("real.ts", patch(1, 0)));
  const branch = [
    user("x"),
    call("p", "edit", { path: "summary" }), result("p", "edit", { patch: patch(3, 0) }),
    call("e", "edit", { path: "asked.ts" }), result("e", "edit", { patch: patch(1, 0) }),
  ];
  const [group] = collectChanges(branch, observed, "/w");
  assert.deepEqual(group.files.map((file) => file.path), ["n.ts", "m.ts", "real.ts"]);
  assert.equal(group.added, 4);
});

test("diagrams: finished replies only, with stable keys", () => {
  const text = "```viz\n{}\n```\n\n```ts\nx\n```\n\n```mermaid\ngraph LR\nA-->B\n```";
  const branch = [user(text), reply(text), reply(text, { stopReason: "aborted" }), reply("```mermaid\ngraph LR")];
  const found = collectDiagrams(branch);
  assert.deepEqual(found.map((item) => [item.key, item.lang]), [[`${branch[1].id}:0`, "viz"], [`${branch[1].id}:1`, "mermaid"]]);
  assert.equal(found[1].source, "graph LR\nA-->B");
});

const WIDE = `flowchart LR
    A[Receive LR vehicle] --> B[Inspect brakes and tires]
    B --> C{Passed?}
    C -->|Yes LR| D[Release vehicle]`;

test("mermaid: turns only the header, and only when it helps", () => {
  assert.equal(turnFlowchart(WIDE), WIDE.replace("flowchart LR", "flowchart TD"));
  assert.equal(turnFlowchart("%% graph LR\ngraph\nA-->B"), "%% graph LR\ngraph LR\nA-->B");
  assert.equal(turnFlowchart("---\ntitle: graph LR\n---\ngraph BT; A-->B"), "---\ntitle: graph LR\n---\ngraph RL; A-->B");
  assert.equal(turnFlowchart("graph LR\nsubgraph x\nA-->B\nend"), undefined);
  assert.equal(turnFlowchart("sequenceDiagram\nA->>B: graph LR"), undefined);

  assert.equal(fitMermaid(WIDE, 200).note, undefined);
  const fitted = fitMermaid(WIDE, 40);
  assert.ok(fitted.art.width <= 40);
  assert.match(fitted.note, /Direction changed/);
  assert.match(fitMermaid(WIDE, 10).note, /^Needs \d+ columns, 10 available$/);
  assert.equal(fitMermaid(WIDE, 10).art, undefined);
  assert.equal(fitMermaid("nonsense", 80).art, undefined);
});

test("agents: same names, a cancelled run, and a final status that stands", () => {
  const agents = new AgentRuns();
  agents.asyncStarted({ id: "a", agent: "scout" }, 1000);
  agents.asyncStarted({ id: "b", agent: "scout" }, 2000);
  agents.asyncComplete({ id: "b", state: "stopped", timestamp: 3000 }, 9999);
  agents.childStatus({ runId: "w", childRunId: "b", status: "started", ts: 2500 });
  agents.asyncComplete({ id: "a", success: true, timestamp: 500 }, 9999);
  const [a, b] = agents.list();
  assert.deepEqual([a.name, a.status, a.createdAt, a.lastAt], ["scout", "done", 1000, 1000]);
  assert.deepEqual([b.name, b.status, b.lastAt], ["scout", "stopped", 3000]);
  for (const junk of [undefined, null, 1, {}, { id: 3 }]) {
    agents.asyncStarted(junk, 1);
    agents.asyncComplete(junk, 1);
    agents.childStatus(junk);
    agents.foreground(junk, 1);
    agents.progress(junk);
    agents.snapshot(junk);
  }
  assert.equal(agents.list().length, 2);
});

test("agents: foreground progress and status snapshots", () => {
  const agents = new AgentRuns();
  agents.foreground({ id: "f", agent: "worker", status: "started" }, 100);
  agents.progress({ runId: "f", progress: [{ index: 0, agent: "worker", status: "running", lastActivityAt: 400 }] });
  agents.progress({ runId: "m", mode: "parallel", progress: [{ index: 0, agent: "x", status: "completed" }, { index: 1, agent: "y", status: "running" }] });
  agents.snapshot({
    version: 1,
    omitted: { children: 0 },
    runs: [
      { id: "s", kind: "subagent", label: "builder", state: "running", startedAt: 200, children: [{ id: "0", kind: "step", label: "l", agent: "builder", state: "running", activity: { lastActivityAt: 700 } }] },
      { id: "w", kind: "workflow", label: "flow", state: "running", startedAt: 200, children: [{ id: "k", kind: "step", label: "k", agent: "reviewer", state: "complete", runId: "child", startedAt: 300, endedAt: 600 }, { id: "h", kind: "host-step", label: "ci", state: "running" }] },
    ],
  });
  agents.snapshot({ version: 2, runs: [{ id: "z", kind: "subagent", label: "z", state: "running" }] });
  assert.deepEqual(agents.list().map((run) => [run.id, run.name, run.depth, run.status, run.createdAt, run.lastAt]), [
    ["f", "worker", 0, "running", 100, 400],
    ["m", "parallel", 0, "running", undefined, undefined],
    ["m#0", "x", 1, "done", undefined, undefined],
    ["m#1", "y", 1, "running", undefined, undefined],
    ["s", "builder", 0, "running", 200, 700],
    ["w", "flow", 0, "running", 200, undefined],
    ["child", "reviewer", 1, "done", 300, 600],
  ]);
});

test("agents: parents that name each other do not hang the list", () => {
  const agents = new AgentRuns();
  agents.asyncStarted({ id: "a", agent: "a", parentWorkflowRunId: "b" }, 1);
  agents.asyncStarted({ id: "b", agent: "b", parentWorkflowRunId: "a" }, 1);
  assert.equal(agents.list().length, 2);
});

test("timeline: shared axis, merged markers and untimed runs", () => {
  const run = (createdAt, lastAt) => ({ id: "x", name: "x", status: "done", createdAt, lastAt });
  const axis = timeAxis([run(0 + 100, 200), run(150, 300), run(undefined, 900)]);
  assert.deepEqual(axis, { start: 100, end: 900 });
  assert.equal(timeline(run(100, 900), axis, 5), "^   *");
  assert.equal(timeline(run(100, 101), axis, 5), "#");
  assert.equal(timeline(run(500, undefined), axis, 5), "  ^");
  assert.equal(timeline(run(undefined, 200), axis, 5), "untimed");
  assert.equal(timeline(run(100, 100), { start: 100, end: 100 }, 5), "#");
  assert.equal(timeAxis([run(undefined, 1)]), undefined);
});

test("runs: calls that ran side by side are trimmed when they finish", () => {
  const runs = new CheckRuns();
  for (let i = 0; i < 60; i++) runs.start(`r${i}`, "x", 0);
  assert.equal(runs.list().length, 60);
  for (let i = 0; i < 60; i++) runs.end(`r${i}`, { isError: false, durationMs: 1, result: output("é".repeat(40_000)) });
  assert.equal(runs.list().length, 50);
  const { text, truncated } = runs.list()[0];
  assert.ok(Buffer.byteLength(text) <= 64 * 1024 && Buffer.byteLength(text) > 64 * 1024 - 4);
  assert.match(text, /^é+$/);
  assert.equal(truncated, true);
});

test("changes: past the memory limit the totals stay and the missing diffs are marked", () => {
  const observed = new ObservedEdits();
  const big = `@@ -0,0 +1 @@\n+${"x".repeat(3_000_000)}\n`;
  for (let i = 0; i < 6; i++) observed.finished(`p/${i}`, "p", toEdit("big.ts", big));
  // Two whole edits, and one entry with the counts of the rest.
  assert.equal(observed.within("p").length, 3);
  const [group] = collectChanges([user("x"), call("p", "script", {}), result("p", "script", {})], observed, "/w");
  assert.deepEqual([group.added, group.files[0].patches.length, group.files[0].partial], [6, 2, true]);
});

test("diagrams: replies are read once, and others are not parsed", () => {
  const slow = reply(`${"> ".repeat(2000)}\n\`\`\`ts\nx\n\`\`\``);
  const started = performance.now();
  assert.deepEqual(collectDiagrams([slow]), []);
  assert.ok(performance.now() - started < 200);
  const branch = [reply("```viz\n{}\n```")];
  assert.equal(collectDiagrams(branch)[0], collectDiagrams([...branch])[0]);
});

test("agents: an outcome replaces what progress claimed", () => {
  for (const [claimed, outcome, shown] of [["completed", "failed", "failed"], ["failed", "aborted", "stopped"]]) {
    const agents = new AgentRuns();
    agents.foreground({ id: "f", agent: "w", status: "started" }, 1);
    agents.progress({ runId: "f", progress: [{ index: 0, agent: "w", status: claimed }] });
    agents.foreground({ id: "f", agent: "w", status: outcome }, 2);
    agents.progress({ runId: "f", progress: [{ index: 0, agent: "w", status: "running" }] });
    assert.equal(agents.list()[0].status, shown);
  }
});

test("agents: a foreground group settles from its results", () => {
  const agents = new AgentRuns();
  const rows = [0, 1, 2].map((index) => ({ index, agent: "w", status: "running" }));
  agents.progress({ runId: "g", mode: "parallel", progress: rows });
  agents.results({ runId: "g", results: [{ index: 0, exitCode: 0 }, { index: 1, exitCode: 1 }, { index: 2, exitCode: 1, stopped: true }] });
  assert.deepEqual(agents.list().map((run) => run.status), ["failed", "done", "failed", "stopped"]);
  agents.results({ runId: "unknown", results: [{ index: 0, exitCode: 0 }] });
  assert.equal(agents.list().length, 4);
});

test("agents: activity before a start learned later is dropped", () => {
  const agents = new AgentRuns();
  agents.asyncStarted({ id: "a", agent: "a" }, 100);
  agents.childStatus({ runId: "w", childRunId: "c", agent: "c", status: "stopping", ts: 200 });
  agents.snapshot({ version: 1, runs: [{ id: "c", kind: "subagent", label: "c", state: "running", startedAt: 500 }] });
  const runs = agents.list();
  assert.equal(runs[1].lastAt, undefined);
  assert.equal(timeline(runs[1], timeAxis(runs), 30).trim(), "^");
  assert.equal(timeline({ ...runs[1], lastAt: 200 }, timeAxis(runs), 30).trim(), "^");
});

test("agents: a planned step gives way to its run, and nested runs are kept", () => {
  const agents = new AgentRuns();
  const flow = (state, children) => ({ version: 1, omitted: { children: 0 }, runs: [{ id: "w", kind: "workflow", label: "flow", state, children }] });
  agents.snapshot(flow("running", [{ id: "review", kind: "step", label: "review", state: "queued" }, { id: "later", kind: "step", label: "later", state: "queued" }]));
  assert.deepEqual(agents.list().map((run) => run.id), ["w", "w/review", "w/later"]);
  agents.snapshot(flow("complete", [{ id: "review", kind: "step", label: "review", state: "complete", runId: "child" }]));
  assert.deepEqual(agents.list().map((run) => [run.id, run.status]), [["w", "done"], ["child", "done"]]);

  agents.snapshot({ version: 1, runs: [{ id: "s", kind: "subagent", label: "s", state: "running", children: [
    { id: "step:0", kind: "step", label: "s", agent: "s", state: "running", children: [{ id: "inner", kind: "subagent", label: "inner", state: "running" }] },
  ] }] });
  assert.deepEqual(agents.list().slice(2).map((run) => [run.id, run.depth]), [["s", 0], ["inner", 1]]);
});

test("runs: finishing in reverse order still keeps the newest calls", () => {
  const runs = new CheckRuns();
  for (let i = 0; i <= 50; i++) runs.start(`r${i}`, "x", 0);
  for (let i = 50; i >= 0; i--) runs.end(`r${i}`, { isError: false, durationMs: 1 });
  assert.deepEqual([runs.list().length, runs.list()[0].id, runs.list().at(-1).id], [50, "r1", "r50"]);
});

test("changes: a script can make very many edits", () => {
  const observed = new ObservedEdits();
  const edit = patch(1, 0);
  for (let i = 0; i < 130_000; i++) observed.finished(`p/${i}`, "p", toEdit(`f${i}.ts`, edit));
  const [group] = collectChanges([user("x"), call("p", "script", {}), result("p", "script", {})], observed, "/w");
  assert.equal(group.added, 130_000);
  assert.ok(group.files.length < 20_000);
  assert.equal(group.files.at(-1).path, "(more files)");
});

test("diagrams: a reply the lexer cannot handle does not hide the others", () => {
  const nested = reply(`${"> ".repeat(2000)}\n\n\`\`\`viz\n{}\n\`\`\``);
  assert.equal(collectDiagrams([nested, reply("```viz\n{}\n```")]).length, 1);
});

test("agents: foreground workflows and their children", () => {
  const agents = new AgentRuns();
  const summary = (workflowState, children) => ({ mode: "workflow", workflowChildren: { version: 1, workflowRunId: "w", workflowState, children } });
  agents.callStarted("w", 3);
  agents.callStarted("background", 4);
  agents.progress(summary("running", [{ childId: "a", state: "pending" }, { childId: "b", state: "pending" }]));
  assert.equal(agents.list()[0].createdAt, 3);
  agents.foreground({ id: "run-a", agent: "scout", status: "started", parentWorkflowRunId: "w" }, 5);
  agents.progress(summary("running", [{ childId: "a", runId: "run-a", agent: "scout", state: "running" }, { childId: "b", state: "pending" }]));
  assert.deepEqual(agents.list().map((run) => [run.id, run.depth, run.status]), [["w", 0, "running"], ["w/b", 1, "queued"], ["run-a", 1, "running"]]);
  agents.results(summary("failed", [{ childId: "a", runId: "run-a", agent: "scout", state: "completed" }, { childId: "b", state: "rejected" }]));
  assert.deepEqual(agents.list().map((run) => run.status), ["failed", "failed", "done"]);
});

test("agents: nested placeholders go away, and a step keeps its run when a report omits it", () => {
  const agents = new AgentRuns();
  const step = (id, state, extra) => ({ id, kind: "step", label: id, state, ...extra });
  const flow = (state, children) => ({ version: 1, omitted: { children: 0 }, runs: [{ id: "w", kind: "workflow", label: "flow", state, children }] });
  agents.snapshot(flow("running", [step("review", "running", { runId: "child", children: [step("nested", "queued")] })]));
  assert.deepEqual(agents.list().map((run) => run.id), ["w", "child", "child/nested"]);
  agents.snapshot(flow("complete", [step("review", "complete")]));
  assert.deepEqual(agents.list().map((run) => [run.id, run.status]), [["w", "done"], ["child", "done"]]);
});

test("agents: every event that names a step links it to its run", () => {
  const announce = {
    child: (agents) => agents.childStatus({ runId: "w", workflowKey: "review", childId: "review", childRunId: "c", agent: "reviewer", status: "started", ts: 5 }),
    async: (agents) => agents.asyncStarted({ id: "c", agent: "reviewer", parentWorkflowRunId: "w", workflowKey: "review" }, 5),
    foreground: (agents) => agents.foreground({ id: "c", agent: "reviewer", status: "started", parentWorkflowRunId: "w", workflowKey: "review" }, 5),
  };
  for (const [name, start] of Object.entries(announce)) {
    const agents = new AgentRuns();
    start(agents);
    agents.asyncComplete({ id: "c", state: "complete", timestamp: 9 }, 9);
    agents.snapshot({ version: 1, omitted: { children: 0 }, runs: [{ id: "w", kind: "workflow", label: "flow", state: "complete", children: [{ id: "review", kind: "step", label: "review", state: "complete" }] }] });
    assert.deepEqual(agents.list().map((run) => [run.id, run.name, run.status]), [["w", "flow", "done"], ["c", "reviewer", "done"]], name);
  }
});

test("agents: a finished child keeps its name when a report leaves it out", () => {
  const agents = new AgentRuns();
  const report = (child) => agents.progress({ workflowChildren: { version: 1, workflowRunId: "w", workflowState: "running", children: [child] } });
  report({ childId: "review", runId: "c", agent: "reviewer", state: "running" });
  report({ childId: "review", runId: "c", state: "completed" });
  assert.deepEqual(agents.list().map((run) => [run.name, run.status]), [["workflow", "running"], ["reviewer", "done"]]);
});
