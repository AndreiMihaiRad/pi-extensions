import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentRuns } from "./agents.ts";
import { asyncChildren, byTime, ChildEdits, childSession, detachedChild, endDetails, foregroundChildren, MAX_FILE_BYTES } from "./child-edits.ts";
import { childAt, childFile, editTurn, KEY, keys, paint, patch, sessionText, tui } from "./helpers.test-util.mjs";
import { Pane } from "./viewer.ts";
import { ChangesView, ContextView } from "./views.ts";

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-visuals-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const main = join(dir, "repo");
  await mkdir(join(main, ".git"), { recursive: true });
  return { dir, main };
}

const reported = (sessionFile, extra = {}) => ({ sessionFile, runId: "r1", index: 0, alone: true, agent: "builder", status: "done", finishedAt: childAt(30), ...extra });
const store = (cwd) => {
  const made = { changes: 0 };
  made.children = new ChildEdits(cwd, () => made.changes++);
  return made;
};
const totals = (entry) => [entry.files.map((file) => file.path), entry.added, entry.removed];

test("a child's edits are its successful edit results, with paths relative to its directory", () => {
  const content = sessionText("/w", [
    ...editTurn("1", "a.ts", patch(2, 1)),
    ...editTurn("2", "/w/src/b.ts", patch(1, 0)),
    ...editTurn("3", "/elsewhere/c.ts", patch(1, 0)),
    ...editTurn("4", "../up.ts", patch(1, 0)),
    ...editTurn("5", "failed.ts", patch(5, 5), { isError: true }),
    ...editTurn("6", "read.ts", patch(5, 5), { toolName: "read" }),
  ]);
  const session = childSession(`${content}{"type":"message","id":"half`, new Set());
  assert.deepEqual(session.edits.map((edit) => edit.path), ["a.ts", "src/b.ts", "/elsewhere/c.ts", "/up.ts"]);
  assert.deepEqual(session.ids.length, session.edits.length);
  assert.equal(childSession("not a session", new Set()), undefined);
  assert.equal(childSession("", new Set()), undefined);
});

test("a forked child's copy of its parent's history is not counted", () => {
  const content = sessionText("/w", [...editTurn("parent", "parent.ts", patch(9, 9), { at: 5 }), ...editTurn("own", "own.ts", patch(1, 0), { at: 20 })], 10);
  const session = childSession(content, new Set());
  assert.deepEqual(session.edits.map((edit) => edit.path), ["own.ts"]);
  assert.deepEqual(session.ids, ["result-own"]);
});

test("a resumed child adds an entry with only its new edits, and repeats add nothing", async (t) => {
  const { dir, main } = await workspace(t);
  const first = editTurn("1", "a.ts", patch(2, 1));
  const file = await childFile(dir, "one", main, first);
  const made = store(main);
  await made.children.add([reported(file)]);
  await made.children.add([reported(file)]);
  // Two events at once must not both count the same entries.
  await Promise.all([made.children.add([reported(file)]), made.children.add([reported(file)])]);
  assert.deepEqual(made.children.list().map(totals), [[["a.ts"], 2, 1]]);
  const content = sessionText(main, [...first, ...editTurn("2", "b.ts", patch(3, 0), { at: 40 })]);
  await writeFile(file, content);
  await made.children.add([reported(file, { runId: "r2", finishedAt: childAt(50) })]);
  assert.deepEqual(made.children.list().map(totals), [[["a.ts"], 2, 1], [["b.ts"], 3, 0]]);
  // Reading never writes.
  assert.equal(await readFile(file, "utf8"), content);
});

test("a failed child keeps the edits it made, and a child without edits adds nothing", async (t) => {
  const { dir, main } = await workspace(t);
  const failed = await childFile(dir, "failed", main, editTurn("1", "a.ts", patch(1, 1)));
  const reviewer = await childFile(dir, "reviewer", main, editTurn("1", "a.ts", patch(1, 1), { toolName: "read" }));
  const made = store(main);
  await made.children.add([reported(failed, { status: "failed" }), reported(reviewer, { agent: "reviewer" })]);
  assert.deepEqual(made.children.list().map((entry) => [entry.child.agent, entry.child.status, entry.added]), [["builder", "failed", 1]]);
});

test("entries are ordered by finish time, whatever order they are read in", async (t) => {
  const { dir, main } = await workspace(t);
  const late = await childFile(dir, "late", main, editTurn("1", "late.ts", patch(1, 0)));
  const early = await childFile(dir, "early", main, editTurn("1", "early.ts", patch(1, 0)));
  const made = store(main);
  await made.children.add([reported(late, { finishedAt: childAt(50) })]);
  await made.children.add([reported(early, { finishedAt: childAt(20) })]);
  const list = made.children.list();
  assert.deepEqual(list.map((entry) => entry.files[0].path), ["early.ts", "late.ts"]);
  const prompts = [{ id: "start" }, { id: "a", at: childAt(1) }, { id: "b", at: childAt(30) }];
  assert.deepEqual(byTime(prompts, list).map((entry) => entry.files?.[0].path ?? entry.id), ["start", "a", "early.ts", "b", "late.ts"]);
});

test("an unreadable or oversized file is shown as unknown until a later read succeeds", async (t) => {
  const { dir, main } = await workspace(t);
  const large = join(dir, "large.jsonl");
  await writeFile(large, "");
  await truncate(large, MAX_FILE_BYTES + 1);
  const garbage = join(dir, "garbage.jsonl");
  await writeFile(garbage, "not a session\n");
  const locked = await childFile(dir, "locked", main, []);
  await chmod(locked, 0);
  // Root can read it anyway.
  const unreadable = process.getuid?.() === 0 ? dir : locked;
  const made = store(main);
  const all = [unreadable, large, garbage, dir].map((file, i) => reported(file, { finishedAt: childAt(30 + i) }));
  await made.children.add(all);
  await made.children.add(all.map((one) => ({ ...one, finishedAt: childAt(90) })));
  const list = made.children.list();
  assert.deepEqual(list.map((entry) => entry.problem), [{}, { bytes: MAX_FILE_BYTES + 1 }, {}, {}]);
  assert.deepEqual(list.map((entry) => entry.at), all.map((one) => one.finishedAt));

  const view = new ChangesView(() => made.children.list().slice(0, 2).map((entry) => ({ ...entry, name: "builder", status: "done" })));
  view.refresh();
  let shown = view.render(100, paint);
  assert.match(shown.head[0], /^2\/2 builder · subagent, done \d\d:\d\d$/);
  assert.equal(shown.head.length, 2);
  assert.match(shown.body.join(" "), /^Its session file is too large to read \(17 MB\), so its edits are unknown\./);
  assert.deepEqual(view.hints, ["←→ entry"]);
  assert.equal(view.key(KEY.enter), undefined);
  view.key(KEY.left);
  shown = view.render(100, paint);
  assert.match(shown.body.join(" "), /Its session file could not be read, so its edits are unknown\./);

  await writeFile(garbage, sessionText(main, editTurn("1", "a.ts", patch(1, 0))));
  await writeFile(large, sessionText(main, []));
  await made.children.add([reported(garbage, { finishedAt: childAt(95) }), reported(large)]);
  assert.deepEqual(made.children.list().map((entry) => [entry.child.sessionFile, entry.problem !== undefined]), [[unreadable, true], [dir, true], [garbage, false]]);
});

test("a file that was never written adds no entry", async (t) => {
  const { dir, main } = await workspace(t);
  const file = join(dir, "never.jsonl");
  const made = store(main);
  await made.children.add([reported(file, { status: "stopped" })]);
  assert.deepEqual([made.children.list(), made.changes], [[], 0]);
  await writeFile(file, sessionText(main, editTurn("1", "a.ts", patch(1, 0))));
  await made.children.add([reported(file)]);
  assert.deepEqual(made.children.list().map(totals), [[["a.ts"], 1, 0]]);
});

test("a child in a worktree or a removed directory is marked as another checkout", async (t) => {
  const { dir, main } = await workspace(t);
  const worktree = join(dir, "worktrees", "pi-worktree-1-0");
  await mkdir(worktree, { recursive: true });
  // A worktree has a `.git` file.
  await writeFile(join(worktree, ".git"), "gitdir: elsewhere\n");
  await mkdir(join(main, "sub"));
  const made = store(main);
  const cwds = [worktree, join(main, "sub"), join(dir, "removed")];
  await made.children.add(await Promise.all(cwds.map(async (cwd, i) => reported(await childFile(dir, `c${i}`, cwd, editTurn("1", join(cwd, "a.ts"), patch(1, 0))), { finishedAt: childAt(30 + i) }))));
  const list = made.children.list();
  assert.deepEqual(list.map((entry) => entry.otherCheckout), [worktree, undefined, join(dir, "removed")]);
  assert.deepEqual(list.map((entry) => entry.files[0].path), ["a.ts", "a.ts", "a.ts"]);
  const view = new ChangesView(() => [{ ...list[0], name: "builder", status: "done" }]);
  view.refresh();
  assert.match(view.render(200, paint).head[2], new RegExp(`^in another checkout: .*pi-worktree-1-0$`));
  assert.match(view.render(56, paint).head[2], /^in another checkout: …/);
  assert.equal(view.render(56, paint).head[2].length, 56);
});

test("a read that finishes after the session is over is ignored", async (t) => {
  const { dir, main } = await workspace(t);
  const file = await childFile(dir, "one", main, editTurn("1", "a.ts", patch(1, 0)));
  const made = store(main);
  const reading = made.children.add([reported(file), reported(join(dir, "missing.jsonl"))]);
  made.children.close();
  await reading;
  assert.deepEqual([made.children.list(), made.changes], [[], 0]);
});

test("only the latest children and their patches are kept", async (t) => {
  const { dir, main } = await workspace(t);
  const made = store(main);
  const big = `@@ -1,0 +1,1 @@\n+${"x".repeat(3_000_000)}\n`;
  const files = [];
  for (let i = 0; i < 3; i++) files.push(await childFile(dir, `big${i}`, main, editTurn("1", `big${i}.ts`, big)));
  await made.children.add(files.map((file, i) => reported(file, { finishedAt: childAt(20 + i) })));
  assert.deepEqual(made.children.list().map((entry) => [entry.files[0].patches.length, entry.files[0].partial, entry.added]), [[0, true, 1], [1, false, 1], [1, false, 1]]);
  const many = [];
  for (let i = 0; i < 51; i++) many.push(reported(await childFile(dir, `n${i}`, main, editTurn("1", `n${i}.ts`, patch(1, 0))), { finishedAt: childAt(40) + i }));
  await made.children.add(many);
  const list = made.children.list();
  assert.equal(list.length, 50);
  assert.equal(list[0].files[0].path, "n1.ts");
});

test("background reports name finished children by results[].sessionPath", () => {
  const event = {
    id: "w", runId: "w", mode: "workflow", timestamp: 5000,
    results: [
      { agent: "builder", status: "completed", runId: "c1", workflowKey: "build", index: 0, sessionFile: "/s/1.jsonl", sessionPath: "/s/1.jsonl" },
      { agent: "reviewer", status: "failed", workflowKey: "review", index: 1, sessionPath: "/s/2.jsonl" },
      { agent: "a", status: "running", index: 2, sessionPath: "/s/3.jsonl" },
      { agent: "b", status: "detached", index: 3, sessionPath: "/s/4.jsonl" },
      // Without a path on disk pi-subagents leaves it out, as for an external CLI.
      { agent: "c", status: "completed", index: 4, sessionFile: "/s/5.jsonl" },
    ],
  };
  assert.deepEqual(asyncChildren(event, 1), [
    { sessionFile: "/s/1.jsonl", runId: "w", childRunId: "c1", step: "build", index: 0, alone: false, agent: "builder", status: "done", finishedAt: 5000 },
    { sessionFile: "/s/2.jsonl", runId: "w", step: "review", index: 1, alone: false, agent: "reviewer", status: "failed", finishedAt: 5000 },
  ]);
  for (const bad of [null, {}, { runId: "x" }, { runId: "x", results: [null, { status: "completed", sessionPath: "relative.jsonl" }] }]) {
    assert.deepEqual(asyncChildren(bad, 1), []);
  }
});

test("an interrupted child has finished, although its progress still says running", () => {
  const row = { agent: "builder", index: 0, exitCode: 0, sessionFile: "/s/1.jsonl", progress: { status: "running" } };
  const statuses = (extra) => foregroundChildren({ mode: "single", runId: "f", results: [{ ...row, ...extra }] }, 7).map(({ status }) => status);
  assert.deepEqual(statuses({}), []);
  assert.deepEqual(statuses({ interrupted: true }), ["paused"]);
  assert.deepEqual(statuses({ stopped: true }), ["stopped"]);
  assert.deepEqual(statuses({ interrupted: true, detached: true }), []);
});

test("a detached child is reported once it finishes", () => {
  const event = { id: "f:0", runId: "f", source: "foreground", mode: "single", agent: "builder", success: true, state: "complete", timestamp: 9, sessionFile: "/s/1.jsonl", taskIndex: 0 };
  const child = { sessionFile: "/s/1.jsonl", runId: "f", index: 0, alone: true, agent: "builder", status: "done", finishedAt: 9 };
  assert.deepEqual(detachedChild(event, 7), [child]);
  assert.deepEqual(detachedChild({ ...event, state: "stopped" }, 7), [{ ...child, status: "stopped" }]);
  assert.deepEqual(detachedChild({ ...event, state: "detached" }, 7), []);
  assert.deepEqual(detachedChild({ ...event, sessionFile: undefined }, 7), []);
});

test("foreground reports name each finished child once", () => {
  const single = { mode: "single", runId: "f", results: [{ agent: "builder", index: 0, exitCode: 0, sessionFile: "/s/1.jsonl" }] };
  assert.deepEqual(foregroundChildren(single, 7), [{ sessionFile: "/s/1.jsonl", runId: "f", index: 0, alone: true, agent: "builder", status: "done", finishedAt: 7 }]);
  const workflow = {
    mode: "workflow",
    runId: "w",
    results: [
      { agent: "builder", index: 0, exitCode: 1, sessionFile: "/s/1.jsonl", workflowKey: "build", runId: "c1" },
      { agent: "scout", index: 0, exitCode: 0, detached: true, sessionFile: "/s/3.jsonl", workflowKey: "later" },
    ],
    workflowChildren: {
      version: 1,
      workflowRunId: "w",
      children: [
        { childId: "build", state: "failed", runId: "c1", agent: "builder", sessionFile: "/s/1.jsonl" },
        { childId: "check", state: "completed", sessionFile: "/s/2.jsonl" },
        { childId: "later", state: "detached", sessionFile: "/s/3.jsonl" },
        { childId: "now", state: "running", sessionFile: "/s/4.jsonl" },
      ],
    },
  };
  assert.deepEqual(foregroundChildren(workflow, 7).map((one) => [one.sessionFile, one.childRunId, one.step, one.agent, one.status, one.alone]), [
    ["/s/1.jsonl", "c1", "build", "builder", "failed", false],
    ["/s/2.jsonl", undefined, "check", "check", "done", false],
  ]);
  assert.deepEqual(foregroundChildren({ mode: "management", results: [] }, 7), []);
  assert.deepEqual(foregroundChildren(undefined, 7), []);
});

test("a call that ends without details falls back to its last update", () => {
  const final = { mode: "single", runId: "a", results: [{ agent: "builder", index: 0, exitCode: 0, sessionFile: "/s/1.jsonl" }] };
  const update = (status, snapshot = {}) => ({ mode: "single", runId: "a", results: [{ index: 0, ...snapshot }], progress: [{ index: 0, agent: "builder", sessionFile: "/s/2.jsonl", status }] });
  const read = (details) => foregroundChildren(details, 1).map((one) => [one.sessionFile, one.status]);
  assert.equal(endDetails(final, update("running")), final);
  assert.deepEqual(endDetails({}, undefined), {});
  assert.deepEqual(read(endDetails({}, update("completed"))), [["/s/2.jsonl", "done"]]);
  assert.deepEqual(read(endDetails({}, update("failed"))), [["/s/2.jsonl", "failed"]]);
  assert.deepEqual(read(endDetails(undefined, update("running"))), [["/s/2.jsonl", "stopped"]]);
  assert.deepEqual(read(endDetails({}, update("running", { interrupted: true }))), [["/s/2.jsonl", "stopped"]]);
  assert.deepEqual(read(endDetails({}, update("completed", { interrupted: true }))), [["/s/2.jsonl", "paused"]]);
  assert.deepEqual(read(endDetails({}, update("detached"))), []);
  assert.deepEqual(read(endDetails({}, update("running", { detached: true }))), []);
});

test("a child is found under the run that Agents lists it as", () => {
  const agents = new AgentRuns();
  const found = (child) => agents.childRun({ alone: false, ...child })?.id;
  agents.asyncStarted({ id: "single", agent: "builder", mode: "single" }, 1);
  assert.equal(found({ runId: "single", index: 0, alone: true }), "single");
  agents.asyncStarted({ id: "group", agents: ["a", "b"], mode: "parallel" }, 1);
  // Without its step, a child of a group is not the group.
  assert.equal(found({ runId: "group", index: 1 }), undefined);
  agents.snapshot({ version: 1, runs: [{ id: "group", kind: "subagent", state: "running", children: [{ id: "step:0", kind: "step", agent: "a", state: "running" }, { id: "step:1", kind: "step", agent: "b", state: "running" }] }] });
  assert.equal(found({ runId: "group", index: 1 }), "group/step:1");
  agents.progress({ runId: "fg", mode: "parallel", progress: [{ index: 0, agent: "a" }, { index: 1, agent: "b" }] });
  assert.equal(found({ runId: "fg", index: 1 }), "fg#1");
  agents.results({ workflowChildren: { version: 1, workflowRunId: "w", workflowState: "completed", children: [{ childId: "build", state: "completed", runId: "c1", agent: "builder" }, { childId: "check", state: "completed" }] } });
  assert.equal(found({ runId: "w", step: "build" }), "c1");
  assert.equal(found({ runId: "w", step: "build", childRunId: "c1" }), "c1");
  assert.equal(found({ runId: "w", step: "check" }), "w/check");
});

test("narrow panes keep a subagent's status, time and counts", () => {
  const long = "a-rather-long-agent-name #2";
  const title = (name, width) => {
    const view = new ChangesView(() => [childEntry("kid", { name, status: "stopped" })]);
    view.refresh();
    return view.render(width, paint).head[0].replaceAll("\x1b[0m", "");
  };
  assert.equal(title("worker #2", 60), "1/1 worker #2 · subagent, stopped 14:32");
  assert.equal(title("worker #2", 32), "1/1 worker #2 · stopped 14:32");
  assert.equal(title(long, 32), "1/1 a-rather… #2 · stopped 14:32");
  const line = (name, width) => {
    const child = childEntry("kid", { name, added: 6, removed: 3 });
    const view = new ContextView(() => ({ usage: { text: "Context", high: false }, runs: [], changes: [], child, diagrams: [], agents: [] }));
    const { body } = view.render(width, paint);
    return body[body.findIndex((row) => row.startsWith("Changes")) + 1].replaceAll("\x1b[0m", "");
  };
  assert.equal(line(long, 80), `          ${long} 1 file +6 -3 (separate)`);
  assert.equal(line(long, 48), "          a-rather-l… #2 1 file +6 -3 (separate)");
  assert.equal(line(long, 38), "          a-rather-lo… #2 1 file +6 -3");
  assert.equal(line(long, 32), "          a-rat… #2 1 file +6 -3");
  assert.equal(line("builder", 32), "          builder 1 file +6 -3");
});

const prompt = (id, path, at = 0) => ({ id, prompt: id, at, files: [{ path, added: 1, removed: 0, patches: [patch(1, 0)], partial: false }], added: 1, removed: 0 });
const childEntry = (id, extra = {}) => ({
  ...prompt(id, `${id}.ts`),
  prompt: undefined,
  name: "builder",
  status: "done",
  at: new Date(2026, 0, 1, 14, 32).getTime(),
  child: { sessionFile: `/s/${id}`, runId: id, alone: true, agent: "builder", status: "done", finishedAt: 0 },
  ...extra,
});

test("changes: opening a diff holds its entry when a child finishes", (t) => {
  let entries = [prompt("first", "a.ts")];
  const made = new Pane(tui(), paint, keys, () => {}, [new ChangesView(() => entries)], "changes");
  t.after(() => made.dispose());
  const text = () => made.render(80).join("\n");
  assert.match(text(), /1\/1 first/);
  made.handleInput(KEY.enter);
  entries = [...entries, childEntry("kid")];
  made.refresh();
  assert.match(text(), /1\/2 first[\s\S]*@@/);
  made.handleInput(KEY.right);
  assert.match(text(), /2\/2 builder · subagent, done 14:32[\s\S]*1 file {2}\+1 -0 {2}recorded edits, not a Git diff/);
  // Closed diffs follow the newest entry again.
  made.handleInput(KEY.left);
  made.handleInput(KEY.enter);
  made.handleInput(KEY.right);
  entries = [...entries, childEntry("next")];
  made.refresh();
  assert.match(text(), /3\/3 builder/);
  // A click on a file holds as well.
  assert.ok(made.handleMouse({ type: "click", button: "left", clickCount: 1, x: 5, y: 5 }));
  entries = [...entries, childEntry("last")];
  made.refresh();
  assert.match(text(), /3\/4 builder[\s\S]*@@/);
});

test("changes: running subagents are named above the entry or the empty text", () => {
  let entries = [];
  let running = ["builder"];
  const view = new ChangesView(() => entries, () => running);
  view.refresh();
  let shown = view.render(200, paint);
  assert.deepEqual(shown.body.slice(0, 2), ["builder running, edits are read when it finishes", ""]);
  assert.match(shown.body[2], /^No edits recorded on this branch or by subagents that finished since this session was opened\./);
  running = ["a", "b"];
  entries = [prompt("p", "a.ts")];
  view.refresh();
  shown = view.render(200, paint);
  assert.deepEqual(shown.head.slice(0, 2), ["2 agents running, edits are read when they finish", "1/1 p"]);
});

test("context: the latest subagent's edits are listed apart from the prompt's", () => {
  const view = new ContextView(() => ({ usage: { text: "Context", high: false }, runs: [], changes: [prompt("p", "a.ts")], child: childEntry("kid", { name: "builder #2" }), diagrams: [], agents: [] }));
  const { body } = view.render(100, paint);
  const at = body.findIndex((line) => line.startsWith("Changes"));
  assert.equal(body[at], "Changes   1 file +1 -0 in the latest edited prompt");
  assert.equal(body[at + 1], "          builder #2 1 file +1 -0 (separate)");
});
