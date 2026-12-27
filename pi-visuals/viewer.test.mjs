import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { KEY, keys, paint, patch, tui } from "./helpers.test-util.mjs";
import { Pane } from "./viewer.ts";
import { AgentsView, ChangesView, ChecksView, ContextView, DiagramsView, displayNames, fileRows, truncateStart } from "./views.ts";

const pane = (t, views, { rows = 24, close = () => {} } = {}) => {
  const screen = tui(rows);
  const made = new Pane(screen, paint, keys, close, views, views[0].id);
  t.after(() => made.dispose());
  return made;
};
const text = (made, width = 60) => made.render(width).join("\n");
const click = (y, extra = {}) => ({ type: "click", button: "left", clickCount: 1, x: 5, y, shift: false, alt: false, ctrl: false, ...extra });
const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");
const run = (extra) => ({ id: "a", command: "make check", status: "running", startedAt: 0, truncated: false, text: lines(100), ...extra });
const file = (path, added, removed) => ({ path, added, removed, patches: [patch(added, removed)], partial: false });

test("checks: follows the tail, freezes when scrolled, and resumes at the end", (t) => {
  let current = [run()];
  const made = pane(t, [new ChecksView(() => current, () => 5000)]);
  assert.match(text(made), /running · 5\.0s/);
  assert.match(text(made), /line 99/);
  made.handleInput(KEY.up);
  current = [run({ text: `${lines(100)}\nnewest`, status: "passed", durationMs: 7000 }), run({ id: "b", command: "other" })];
  made.refresh();
  assert.match(text(made), /passed · 7\.0s · paused, newer output below/);
  assert.match(text(made), /make check/);
  assert.doesNotMatch(text(made), /newest/);
  made.handleInput(KEY.end);
  assert.match(text(made), /newest/);
  assert.doesNotMatch(text(made), /paused/);
  made.handleInput(KEY.right);
  assert.match(text(made), /2\/2 other/);
});

const footer = (made, width = 80) => made.render(width).at(-2).slice(1, -1).trim();

test("checks: the footer offers the keys that work before, during and after a pause", (t) => {
  let current = [];
  const made = pane(t, [new ChecksView(() => current)]);
  assert.equal(footer(made), "tab view · esc close");
  current = [run({ text: "short" })];
  made.refresh();
  assert.equal(footer(made), "tab view · esc close");
  current = [run()];
  made.refresh();
  assert.equal(footer(made), "100% · ↑ pause · tab view · esc close");
  current = [run(), run({ id: "b" })];
  made.refresh();
  assert.equal(footer(made), "100% · ←→ command · ↑ pause · tab view · esc close");
  made.handleInput(KEY.up);
  assert.equal(footer(made), "99% · end resume · ←→ command · ↑↓ scroll · tab view · esc close");
  made.handleInput(KEY.end);
  assert.match(footer(made), /↑ pause/);
});

test("changes and diagrams: the footer lists only keys that do something", (t) => {
  let changes = [];
  let diagrams = [];
  const made = pane(t, [new ChangesView(() => changes), new DiagramsView(() => diagrams)]);
  assert.equal(footer(made), "tab view · esc close");
  const prompt = (id) => ({ id, prompt: "x", files: [file("a.ts", 40, 0)], added: 40, removed: 0 });
  changes = [prompt("p")];
  made.refresh();
  assert.equal(footer(made), "enter diffs · tab view · esc close");
  changes = [prompt("p"), prompt("q")];
  made.refresh();
  assert.equal(footer(made), "←→ entry · enter diffs · tab view · esc close");
  made.handleInput(KEY.enter);
  assert.equal(footer(made), "0% · ←→ entry · enter diffs · ↑↓ scroll · tab view · esc close");
  made.handleInput(KEY.tab);
  assert.equal(footer(made), "tab view · esc close");
  const diagram = (key) => ({ key, lang: "viz", source: "{}", bytes: 2 });
  diagrams = [diagram("k")];
  made.refresh();
  assert.equal(footer(made), "s source · tab view · esc close");
  diagrams = [diagram("k"), diagram("l")];
  made.refresh();
  assert.equal(footer(made), "←→ diagram · s source · tab view · esc close");
});

test("a narrow footer drops the position, then the last keys, and keeps esc", (t) => {
  const made = pane(t, [new ChecksView(() => [run(), run({ id: "b" })])]);
  made.render(80);
  made.handleInput(KEY.up);
  assert.equal(footer(made, 66), "end resume · ←→ command · ↑↓ scroll · tab view · esc close");
  assert.equal(footer(made, 54), "end resume · ←→ command · tab view · esc close");
  assert.equal(footer(made, 37), "end resume · tab view · esc close");
  assert.equal(footer(made, 26), "tab view · esc close");
  assert.equal(footer(made, 16), "esc close");
});

test("narrow tabs keep the active one visible and clickable", (t) => {
  const made = pane(t, everyView());
  const tabs = () => made.render(36)[1].slice(1, -1).replaceAll("\x1b[0m", "").trim();
  assert.equal(tabs(), "Context  Checks  Changes  Diagr…");
  for (const label of ["Checks", "Changes", "Diagrams", "Agents"]) {
    made.handleInput(KEY.tab);
    assert.ok(tabs().includes(label), `${label}: ${tabs()}`);
  }
  assert.equal(tabs(), "… Changes  Diagrams  Agents");
  assert.deepEqual(made.handleMouse(click(1, { x: 4 })), { handled: true });
  assert.match(text(made), /recorded edits/);
});

test("tabs that are cut off or left out cannot be clicked where they are not drawn", (t) => {
  const made = pane(t, everyView());
  const tabs = (width) => made.render(width)[1].replaceAll("\x1b[0m", "");
  for (let i = 0; i < 3; i++) made.handleInput(KEY.tab);
  assert.equal(tabs(14), "│ … Diagrams │");
  assert.equal(tabs(26), "│ … Changes  Diagrams  … │");
  for (const x of [23, 24, 25]) assert.equal(made.handleMouse(click(1, { x })), undefined);
  assert.equal(tabs(28), "│ … Changes  Diagrams  Ag… │");
  assert.equal(made.handleMouse(click(1, { x: 25 })), undefined);
  assert.deepEqual(made.handleMouse(click(1, { x: 24 })), { handled: true });
  assert.match(tabs(28), /Agents/);
});

test("checks: output cannot reach the terminal raw", (t) => {
  const made = pane(t, [new ChecksView(() => [run({ text: "10%\r100%\n\x1b[2Jred\x07\ttab" })])]);
  const shown = text(made);
  // Truncation adds its own resets; anything else would come from the output.
  assert.doesNotMatch(shown.replaceAll("\x1b[0m", ""), /\x1b|\x07|\t|\r|│ 10%/);
  assert.match(shown, /│ 100%/);
});

test("changes: totals, bars, and diffs on enter or click", (t) => {
  const prompt = { id: "p", prompt: "fix it", files: [file("src/layout.ts", 12, 4), file("tests/view.ts", 4, 0)], added: 16, removed: 4 };
  const made = pane(t, [new ChangesView(() => [prompt])], { rows: 60 });
  assert.match(text(made), /2 files {2}\+16 -4/);
  assert.match(text(made), /├─ src\/layout\.ts {2}\+12 -4 {2}\+{6}--/);
  assert.doesNotMatch(text(made), /@@/);
  made.handleInput(KEY.enter);
  assert.equal(text(made).match(/@@ -/g).length, 2);
  made.handleInput(KEY.enter);
  assert.doesNotMatch(text(made), /@@/);
  assert.deepEqual(made.handleMouse(click(5)), { handled: true });
  assert.equal(text(made).match(/@@ -/g).length, 1);
});

test("changes: narrow rows drop the bar first, then shorten the start of the path", () => {
  const files = [file("packages/one/view.ts", 12, 4), file("packages/two/view.ts", 1, 0)];
  assert.match(fileRows(files, 60, paint)[0], /\+{6}--$/);
  assert.equal(fileRows(files, 32, paint)[0], "├─ packages/one/view.ts  +12 -4");
  assert.equal(fileRows(files, 24, paint)[1], "╰─ …/two/view.ts   +1 -0");
  assert.equal(truncateStart("abcdef", 3), "…ef");
});

test("diagrams: s and a plain click toggle the source; other clicks do not", (t) => {
  const made = pane(t, [new DiagramsView(() => [{ key: "e:0", lang: "viz", source: '{"type":"matrix","rows":[[1,2]]}', bytes: 9 }])]);
  assert.match(text(made), /viz preview[\s\S]*│ 1 │ 2 │/);
  made.handleInput("s");
  assert.match(text(made), /viz source[\s\S]*"rows"/);
  assert.match(text(made, 30), /viz source/);
  made.handleInput("s");
  text(made);
  for (const other of [{ clickCount: 2 }, { shift: true }, { button: "right" }, { type: "drag" }, { y: 15 }]) {
    assert.equal(made.handleMouse(click(4, other)), undefined);
  }
  assert.match(text(made), /preview/);
  assert.deepEqual(made.handleMouse(click(4)), { handled: true });
  assert.match(text(made), /source/);
});

test("diagrams: undrawable input shows its source and the reason", (t) => {
  const made = pane(t, [new DiagramsView(() => [{ key: "e:0", lang: "viz", source: "{}", bytes: 2 }])]);
  assert.match(text(made), /viz source[\s\S]*Cannot draw this: type must be/);
});

test("agents: numbered duplicates, and no chart when narrow", (t) => {
  const runs = [
    { id: "a", name: "scout", status: "done", createdAt: 1000, lastAt: 41_000, depth: 0 },
    { id: "b", name: "scout", status: "running", createdAt: 2000, lastAt: 3000, depth: 1 },
  ];
  assert.deepEqual(displayNames(runs), ["scout #1", "scout #2"]);
  const made = pane(t, [new AgentsView(() => runs)]);
  assert.match(text(made, 80), /\+0s +\+40s/);
  assert.match(text(made, 80), /scout #1 +done +\^ +\*/);
  assert.doesNotMatch(text(made, 40), /\^/);
  assert.match(text(made, 40), /scout #2 +running/);
  const long = pane(t, [new AgentsView(() => runs.map((one) => ({ ...one, name: "frontend-accessibility-specialist" })))]);
  assert.match(text(long, 36).replaceAll("\x1b[0m", ""), /frontend-acc\S*… #1 +done[\s\S]*… #2 +running/);
});

test("context: the estimate note wraps when narrow and stays on one row when wide", (t) => {
  const note = "Pi's estimate: last reported usage plus trailing messages";
  const usage = { text: "Context", high: false };
  const made = pane(t, [new ContextView(() => ({ usage, runs: [], changes: [], diagrams: [], agents: [] }))]);
  const rows = (width) => made.render(width).map((row) => row.slice(1, -1).trim());
  const narrow = rows(30);
  const start = narrow.findIndex((row) => row.startsWith("Pi's"));
  const end = narrow.indexOf("", start);
  assert.ok(end - start > 1);
  assert.equal(narrow.slice(start, end).join(" "), note);
  const wide = rows(80);
  assert.equal(wide[wide.indexOf(note) + 1], "");
});

const everyView = () => {
  const changes = [{ id: "p", prompt: "日本 prompt", files: [file("a/日本.ts", 1, 0), file("b.ts", 0, 0)], added: 1, removed: 0 }];
  const diagrams = [{ key: "k", lang: "mermaid", source: "graph LR\nA[日本語]-->B" }];
  const agents = [{ id: "a", name: "日本", status: "running", depth: 0 }];
  return [
    new ContextView(() => ({ usage: { text: "Context", high: true, percent: 90 }, runs: [run()], changes, diagrams, agents })),
    new ChecksView(() => [run({ text: "日本語 ".repeat(50) })]),
    new ChangesView(() => changes),
    new DiagramsView(() => diagrams),
    new AgentsView(() => agents),
  ];
};

test("every view fits any size and leaves room for a body row", (t) => {
  for (const views of [everyView(), [new ChecksView(() => []), new ChangesView(() => []), new DiagramsView(() => []), new AgentsView(() => [])]]) {
    for (const rows of [3, 10, 40]) {
      const made = pane(t, views, { rows });
      for (const _view of views) {
        for (let width = 1; width <= 120; width += 7) {
          const shown = made.render(width);
          assert.equal(shown.length, Math.max(6, Math.floor(rows * 0.8)));
          for (const row of shown) assert.ok(visibleWidth(row) <= width, `${width}: ${row}`);
        }
        made.handleInput(KEY.tab);
      }
    }
  }
});

test("tabs switch by key and click; escape closes", (t) => {
  let closed = 0;
  const made = pane(t, everyView(), { close: () => closed++ });
  text(made);
  made.handleInput(KEY.tab);
  assert.match(text(made), /make check/);
  assert.deepEqual(made.handleMouse(click(1, { x: 3 })), { handled: true });
  assert.match(text(made), /Pi's estimate/);
  made.handleInput(KEY.esc);
  assert.equal(closed, 1);
});

test("changes: a huge diff is cut short, and missing ones are mentioned", () => {
  const view = new ChangesView(() => [{ id: "p", prompt: "x", files: [{ ...file("a.ts", 130_000, 0), partial: true }], added: 130_000, removed: 0 }]);
  view.refresh();
  view.key(KEY.enter);
  const { body } = view.render(60, paint);
  assert.ok(body.length < 2100);
  assert.match(body.at(-3), /… 128001 more lines/);
  assert.match(body.at(-2), /not kept/);
});

test("a failing view does not take the terminal down", (t) => {
  const fail = () => { throw new Error("x"); };
  assert.match(text(pane(t, [new AgentsView(fail)])), /could not be drawn/);
  assert.match(text(pane(t, [new ChangesView(fail)])), /No edits recorded/);
});
