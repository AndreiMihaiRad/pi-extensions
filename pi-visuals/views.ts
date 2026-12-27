/** The five `/visuals` views. Each reads its data through a function, so it never holds on to a session. */
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type AgentRun, type AgentStatus, timeAxis, timeline } from "./agents.ts";
import { changeBar, type FileChange, type PromptChanges } from "./changes.ts";
import type { ChildChanges } from "./child-edits.ts";
import type { UsageSummary } from "./context.ts";
import type { Diagram } from "./diagrams.ts";
import { fitMermaid } from "./mermaid.ts";
import { type CheckRun, formatDuration, type RunStatus } from "./runs.ts";
import { type KeyOutcome, type Paint, plain, type Rendered, type View } from "./viewer.ts";
import { drawViz, parseViz } from "./viz.ts";

const isLeft = (data: string): boolean => matchesKey(data, Key.left);
const isRight = (data: string): boolean => matchesKey(data, Key.right);
const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));
const wrap = (text: string, width: number): string[] => text.split("\n").flatMap((line) => wrapTextWithAnsi(plain(line), width));
const oneLine = (text: string): string => plain(text.replace(/\s+/g, " ").trim());

/** Keeps the end, which tells paths apart. */
export function truncateStart(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  if (width <= 0) return "";
  const characters = [...text];
  while (characters.length > 0 && visibleWidth(characters.join("")) > width - 1) characters.shift();
  return `…${characters.join("")}`;
}

/** Steps through keyed items, following the newest one until the user picks another. */
class Selection<T> {
  private items: readonly T[] = [];
  private picked: string | undefined;
  private readonly keyOf: (item: T) => string;

  constructor(keyOf: (item: T) => string) {
    this.keyOf = keyOf;
  }

  update(items: readonly T[]): void {
    this.items = items;
  }

  get size(): number {
    return this.items.length;
  }

  get index(): number {
    const at = this.picked === undefined ? -1 : this.items.findIndex((item) => this.keyOf(item) === this.picked);
    return at < 0 ? this.items.length - 1 : at;
  }

  get current(): T | undefined {
    return this.items[this.index];
  }

  key(data: string): boolean {
    const step = isLeft(data) ? -1 : isRight(data) ? 1 : 0;
    const next = this.index + step;
    const item = this.items[next];
    if (step === 0 || !item) return false;
    this.picked = next === this.items.length - 1 ? undefined : this.keyOf(item);
    return true;
  }

  /** Stay on the current item when newer ones arrive. */
  hold(): void {
    if (this.current) this.picked = this.keyOf(this.current);
  }

  /** Follow the newest item again, if that is the current one. */
  release(): void {
    if (this.index === this.items.length - 1) this.picked = undefined;
  }

  get position(): string {
    return `${this.index + 1}/${this.size}`;
  }
}

/** A finished subagent's edits, named and coloured as in Agents. */
export interface ChildEntry extends ChildChanges {
  name: string;
  status: AgentStatus;
}
export type ChangeEntry = PromptChanges | ChildEntry;

const fileCount = (files: readonly FileChange[]): string => `${files.length} ${files.length === 1 ? "file" : "files"}`;

// --- Context ----------------------------------------------------------------

const LABEL_WIDTH = 10;
/** A shorter name says too little to keep `(separate)` for it. */
const MIN_NAME = 4;

const runNumber = (name: string): string => / #\d+$/.exec(name)?.[0] ?? "";

/** Keeps the number that tells runs of one agent apart. */
function shortenName(name: string, width: number): string {
  const number = runNumber(name);
  if (visibleWidth(name) <= width || width < number.length + 2) return truncateToWidth(name, Math.max(1, width), "…");
  return truncateToWidth(name.slice(0, name.length - number.length), width - number.length, "…") + number;
}

/** The counts stay: the name is shortened first, and then `(separate)` is left out. */
function childFact(child: ChildEntry, width: number): string {
  const name = oneLine(child.name);
  const counts = ` ${fileCount(child.files)} +${child.added} -${child.removed}`;
  const marked = `${counts} (separate)`;
  const tail = width - visibleWidth(marked) >= Math.min(MIN_NAME + runNumber(name).length, visibleWidth(name)) ? marked : counts;
  return `${shortenName(name, width - visibleWidth(tail))}${tail}`;
}

export class ContextView implements View {
  readonly id = "context";
  readonly label = "Context";
  private readonly load: () => {
    usage: UsageSummary;
    runs: CheckRun[];
    changes: PromptChanges[];
    /** The latest subagent with edits. */
    child?: ChildEntry | undefined;
    diagrams: Diagram[];
    agents: AgentRun[];
  };

  constructor(load: ContextView["load"]) {
    this.load = load;
  }

  render(width: number, paint: Paint): Rendered {
    const { usage, runs, changes, child, diagrams, agents } = this.load();
    const body = [paint.fg(usage.high ? "warning" : "text", usage.text)];
    if (usage.percent !== undefined && width >= 20) {
      const cells = Math.min(40, width);
      const used = Math.round((cells * usage.percent) / 100);
      body.push(paint.fg(usage.high ? "warning" : "accent", "█".repeat(used)) + paint.fg("dim", "░".repeat(cells - used)));
    }
    body.push(...wrap("Pi's estimate: last reported usage plus trailing messages", width).map((line) => paint.fg("dim", line)), "");
    const active = (count: number): string => (count > 0 ? `, ${count} active` : "");
    const running = runs.filter((run) => run.status === "running" || run.status === "pending").length;
    const working = agents.filter((run) => ["queued", "running", "stopping"].includes(run.status)).length;
    const last = changes.at(-1);
    const facts: [string, string][] = [
      ["Checks", `${runs.length} Bash ${runs.length === 1 ? "call" : "calls"}${active(running)}`],
      ["Changes", last ? `${fileCount(last.files)} +${last.added} -${last.removed} in the latest edited prompt` : "none recorded"],
      ...(child ? [["", childFact(child, width - LABEL_WIDTH)] as [string, string]] : []),
      ["Diagrams", String(diagrams.length)],
      ["Agents", `${agents.length} observed${active(working)}`],
    ];
    for (const [name, value] of facts) body.push(`${paint.fg("muted", pad(name, LABEL_WIDTH))}${value}`);
    return { head: [], body };
  }
}

// --- Checks -----------------------------------------------------------------

const RUN_COLOR: Record<RunStatus, "muted" | "accent" | "success" | "error" | "warning"> = {
  pending: "muted",
  running: "accent",
  passed: "success",
  failed: "error",
  "not run": "warning",
};

export class ChecksView implements View {
  readonly id = "checks";
  readonly label = "Checks";
  readonly tail = true;
  private readonly runs = new Selection<CheckRun>((run) => run.id);
  private readonly load: () => CheckRun[];
  private readonly now: () => number;
  /** The text shown while paused; the run itself keeps collecting. */
  private frozen: { id: string; text: string } | undefined;

  constructor(load: () => CheckRun[], now: () => number = Date.now) {
    this.load = load;
    this.now = now;
  }

  get hints(): string[] {
    return this.runs.size > 1 ? ["←→ command"] : [];
  }

  refresh(): void {
    this.runs.update(this.load());
  }

  live(): boolean {
    const status = this.runs.current?.status;
    return status === "running" || status === "pending";
  }

  follow(following: boolean): void {
    const run = this.runs.current;
    if (following || !run) {
      this.frozen = undefined;
      this.runs.release();
      return;
    }
    this.runs.hold();
    this.frozen = { id: run.id, text: run.text };
  }

  key(data: string): KeyOutcome {
    return this.runs.key(data) ? "reset" : undefined;
  }

  render(width: number, paint: Paint): Rendered {
    const run = this.runs.current;
    if (!run) return { head: [], body: wrap("No Bash calls from the agent since this session was opened.", width) };
    const paused = this.frozen?.id === run.id ? this.frozen : undefined;
    const elapsed = run.durationMs ?? (this.live() ? this.now() - run.startedAt : undefined);
    const facts = [
      paint.fg(RUN_COLOR[run.status], run.status),
      ...(run.exitCode === undefined ? [] : [`exit ${run.exitCode}`]),
      ...(elapsed === undefined ? [] : [formatDuration(elapsed)]),
      ...(run.truncated ? ["output truncated"] : []),
      ...(run.parentId === undefined ? [] : ["run by a script"]),
      ...(paused ? [paint.fg("warning", paused.text === run.text ? "paused" : "paused, newer output below")] : []),
    ];
    const text = (paused ?? run).text.replace(/\r\n/g, "\n").replace(/\n+$/, "");
    // A carriage return redraws the line, so only the last version of it was visible.
    const lines = text.split("\n").map((line) => line.slice(line.lastIndexOf("\r") + 1));
    return {
      head: [`${paint.fg("muted", this.runs.position)} ${paint.bold(oneLine(run.command))}`, facts.join(" · "), ""],
      body: text === "" ? [paint.fg("dim", "(no output)")] : wrap(lines.join("\n"), width),
    };
  }
}

// --- Changes ----------------------------------------------------------------

export function fileRows(files: readonly FileChange[], width: number, paint: Paint): string[] {
  const maxChurn = Math.max(0, ...files.map((file) => file.added + file.removed));
  const counts = files.map((file) => [`+${file.added}`, `-${file.removed}`] as const);
  const addWidth = Math.max(0, ...counts.map(([added]) => added.length));
  const removeWidth = Math.max(0, ...counts.map(([, removed]) => removed.length));
  const names = files.map((file) => plain(file.path));
  const longest = Math.max(0, ...names.map(visibleWidth));
  const fixed = 3 + 2 + addWidth + 1 + removeWidth;
  // Bars go before any path is shortened.
  const bars = files.length > 1 && width >= fixed + longest + 10;
  const nameWidth = Math.max(1, Math.min(longest, width - fixed));
  return files.map((file, i) => {
    const branch = files.length === 1 ? "── " : i === files.length - 1 ? "╰─ " : "├─ ";
    const [added, removed] = counts[i]!;
    const bar = changeBar(file, maxChurn);
    return (
      paint.fg("dim", branch) +
      pad(truncateStart(names[i]!, nameWidth), nameWidth) +
      `  ${paint.fg("toolDiffAdded", added.padStart(addWidth))} ${paint.fg("toolDiffRemoved", removed.padStart(removeWidth))}` +
      (bars ? `  ${paint.fg("toolDiffAdded", "+".repeat(bar.plus))}${paint.fg("toolDiffRemoved", "-".repeat(bar.minus))}` : "")
    );
  });
}

export class ChangesView implements View {
  readonly id = "changes";
  readonly label = "Changes";
  private readonly entries = new Selection<ChangeEntry>((entry) => entry.id);
  private readonly load: () => ChangeEntry[];
  /** Names of the subagents still at work. */
  private readonly running: () => readonly string[];
  private readonly open = new Set<string>();
  /** File shown on each body row of the last layout. */
  private rowFiles: (string | undefined)[] = [];

  constructor(load: () => ChangeEntry[], running: () => readonly string[] = () => []) {
    this.load = load;
    this.running = running;
  }

  get hints(): string[] {
    return [...(this.entries.size > 1 ? ["←→ entry"] : []), ...(this.entries.current?.files.length ? ["enter diffs"] : [])];
  }

  refresh(): void {
    this.entries.update(this.load());
  }

  private keyOf(file: FileChange): string {
    return `${this.entries.current?.id}\0${file.path}`;
  }

  key(data: string): KeyOutcome {
    if (this.entries.key(data)) {
      this.holdWhileOpen();
      return "reset";
    }
    const files = this.entries.current?.files;
    if (!matchesKey(data, Key.enter) || !files?.length) return undefined;
    const keys = files.map((file) => this.keyOf(file));
    const allOpen = keys.every((key) => this.open.has(key));
    for (const key of keys) this.setOpen(key, !allOpen);
    this.holdWhileOpen();
    return "reset";
  }

  click(row: number): KeyOutcome {
    const key = this.rowFiles[row];
    if (key === undefined) return undefined;
    this.setOpen(key, !this.open.has(key));
    this.holdWhileOpen();
    return "keep";
  }

  private setOpen(key: string, open: boolean): void {
    if (open) this.open.add(key);
    else this.open.delete(key);
  }

  /** A newer entry must not replace a diff that is being read. */
  private holdWhileOpen(): void {
    if (this.entries.current?.files.some((file) => this.open.has(this.keyOf(file)))) this.entries.hold();
    else this.entries.release();
  }

  private title(entry: ChangeEntry, width: number, paint: Paint): string[] {
    const position = paint.fg("muted", this.entries.position);
    const counts = `${fileCount(entry.files)}  ${paint.fg("toolDiffAdded", `+${entry.added}`)} ${paint.fg("toolDiffRemoved", `-${entry.removed}`)}  ${paint.fg("dim", "recorded edits, not a Git diff")}`;
    if (!("child" in entry)) return [`${position} ${paint.bold(oneLine(entry.prompt) || "(no prompt text)")}`, counts];
    const status = `${entry.status} ${clock(entry.at)}`;
    const name = oneLine(entry.name);
    // The status and time stay: the kind goes first, then the end of the name.
    const room = width - visibleWidth(`${this.entries.position} ${status}`);
    const kind = visibleWidth(`${name} · subagent, `) <= room ? " · subagent, " : " · ";
    const shown = shortenName(name, room - visibleWidth(kind));
    const elsewhere = "in another checkout: ";
    return [
      `${position} ${paint.bold(shown)}${paint.fg("dim", kind)}${paint.fg(AGENT_COLOR[entry.status], status)}`,
      ...(entry.problem ? [] : [counts]),
      ...(entry.otherCheckout === undefined
        ? []
        : [paint.fg("warning", `${elsewhere}${truncateStart(oneLine(entry.otherCheckout), width - elsewhere.length)}`)]),
    ];
  }

  render(width: number, paint: Paint): Rendered {
    this.rowFiles = [];
    const entry = this.entries.current;
    const names = this.running();
    const working =
      names.length === 0
        ? []
        : [paint.fg("dim", names.length === 1 ? `${oneLine(names[0]!)} running, edits are read when it finishes` : `${names.length} agents running, edits are read when they finish`)];
    if (!entry) {
      const empty = "No edits recorded on this branch or by subagents that finished since this session was opened. Only the edit tool reports patches; shell and write calls do not.";
      return { head: [], body: [...working, ...(working.length ? [""] : []), ...wrap(empty, width)] };
    }
    const head = [...working, ...this.title(entry, width, paint), ""];
    if ("child" in entry && entry.problem) {
      const { bytes } = entry.problem;
      const reason = bytes === undefined ? "could not be read" : `is too large to read (${Math.ceil(bytes / (1024 * 1024))} MB)`;
      return { head, body: wrap(`Its session file ${reason}, so its edits are unknown.`, width) };
    }
    const body: string[] = [];
    fileRows(entry.files, width, paint).forEach((row, i) => {
      const file = entry.files[i]!;
      this.rowFiles[body.length] = this.keyOf(file);
      body.push(row);
      if (!this.open.has(this.keyOf(file))) return;
      for (const line of diffRows(file, width, paint)) body.push(line);
      body.push("");
    });
    return { head, body };
  }
}

/** Local time of day. */
function clock(at: number): string {
  const date = new Date(at);
  return [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
}

/** Lines shown per file; the counts always cover all of them. */
const MAX_DIFF_LINES = 2000;

function diffRows(file: FileChange, width: number, paint: Paint): string[] {
  const lines = file.patches.flatMap((patch) => {
    const all = patch.replace(/\n$/, "").split("\n");
    return all.slice(Math.max(0, all.findIndex((line) => line.startsWith("@@"))));
  });
  const rows = lines.slice(0, MAX_DIFF_LINES).flatMap((line) => {
    const color = line.startsWith("@@") ? "muted" : line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext";
    return wrap(line, Math.max(1, width - 3)).map((part) => `   ${paint.fg(color, part)}`);
  });
  const note = (text: string): number => rows.push(`   ${paint.fg("dim", text)}`);
  if (lines.length > MAX_DIFF_LINES) note(`… ${lines.length - MAX_DIFF_LINES} more lines`);
  if (file.partial) note("Diffs of some edits were not kept");
  return rows;
}

// --- Diagrams ---------------------------------------------------------------

const SPAN_COLOR = { border: "borderMuted", text: "text", edge: "accent", edgeLabel: "text", title: "accent", none: "text" } as const;

export class DiagramsView implements View {
  readonly id = "diagrams";
  readonly label = "Diagrams";
  private readonly diagrams = new Selection<Diagram>((diagram) => diagram.key);
  private readonly load: () => Diagram[];
  private source = false;

  constructor(load: () => Diagram[]) {
    this.load = load;
  }

  get hints(): string[] {
    return [...(this.diagrams.size > 1 ? ["←→ diagram"] : []), ...(this.diagrams.current ? ["s source"] : [])];
  }

  refresh(): void {
    this.diagrams.update(this.load());
  }

  private toggle(): KeyOutcome {
    if (!this.diagrams.current) return undefined;
    this.diagrams.hold();
    this.source = !this.source;
    return "reset";
  }

  key(data: string): KeyOutcome {
    if (data === "s") return this.toggle();
    return this.diagrams.key(data) ? "reset" : undefined;
  }

  click(row: number): KeyOutcome {
    return row < this.rows ? this.toggle() : undefined;
  }

  private rows = 0;

  render(width: number, paint: Paint): Rendered {
    const diagram = this.diagrams.current;
    this.rows = 0;
    if (!diagram) return { head: [], body: wrap("No viz or mermaid blocks in finished replies on this branch.", width) };
    const drawn: { rows?: string[]; note?: string } = this.source ? {} : draw(diagram, width, paint);
    const body = drawn.rows ?? wrap(diagram.source, width);
    this.rows = body.length;
    const mode = drawn.rows ? "preview" : "source";
    return {
      head: [
        `${paint.fg("muted", this.diagrams.position)} ${paint.bold(diagram.lang)} ${paint.fg("dim", mode)}`,
        ...(drawn.note ? [paint.fg("warning", plain(drawn.note))] : []),
        "",
      ],
      body,
    };
  }
}

function draw(diagram: Diagram, width: number, paint: Paint): { rows?: string[]; note?: string } {
  if (diagram.lang === "mermaid") {
    const { art, note } = fitMermaid(diagram.source, width);
    const rows = art?.styled.map((row) => row.map((span) => paint.fg(SPAN_COLOR[span.role], plain(span.text))).join(""));
    return { ...(rows ? { rows } : {}), ...(note ? { note } : {}) };
  }
  const parsed = parseViz(diagram.source, diagram.bytes);
  if (!parsed.ok) return { note: `Cannot draw this: ${parsed.error}` };
  const rows = drawViz(parsed.viz, width);
  return rows ? { rows } : { note: `Does not fit in ${width} columns` };
}

// --- Agents -----------------------------------------------------------------

const AGENT_COLOR: Record<AgentStatus, "muted" | "accent" | "success" | "error" | "warning"> = {
  queued: "muted",
  running: "accent",
  stopping: "warning",
  paused: "warning",
  done: "success",
  partial: "warning",
  failed: "error",
  stopped: "warning",
};
const MIN_CHART = 26;

/** Two agents with one name stay distinguishable. */
export function displayNames(runs: readonly { name: string }[]): string[] {
  const totals = new Map<string, number>();
  for (const run of runs) totals.set(run.name, (totals.get(run.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return runs.map(({ name }) => {
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    return totals.get(name)! > 1 ? `${name} #${nth}` : name;
  });
}

export class AgentsView implements View {
  readonly id = "agents";
  readonly label = "Agents";
  private readonly load: () => (AgentRun & { depth: number })[];

  constructor(load: () => (AgentRun & { depth: number })[]) {
    this.load = load;
  }

  render(width: number, paint: Paint): Rendered {
    const runs = this.load();
    if (runs.length === 0) {
      return { head: [], body: wrap("No subagent runs observed since this session was opened. Runs are reported by the pi-subagents package.", width) };
    }
    const names = displayNames(runs).map((name, i) => "  ".repeat(Math.min(4, runs[i]!.depth)) + oneLine(name));
    const statusWidth = Math.max(...runs.map((run) => run.status.length));
    const nameWidth = Math.max(1, Math.min(Math.max(...names.map(visibleWidth)), 32, width - statusWidth - 2));
    const axis = timeAxis(runs);
    const chart = width - nameWidth - statusWidth - 4;
    const showChart = axis !== undefined && chart >= MIN_CHART;
    const body = runs.map((run, i) => {
      const name = pad(shortenName(names[i]!, nameWidth), nameWidth);
      const status = paint.fg(AGENT_COLOR[run.status], pad(run.status, statusWidth));
      return `${name}  ${status}${showChart ? `  ${paint.fg("accent", timeline(run, axis, chart))}` : ""}`;
    });
    if (!showChart) return { head: [], body };
    const end = `+${formatDuration(axis.end - axis.start)}`;
    const scale = `+0s${" ".repeat(Math.max(1, chart - 3 - end.length))}${end}`;
    return {
      head: [paint.fg("dim", " ".repeat(nameWidth + statusWidth + 4) + scale)],
      body: [...body, "", ...wrap("^ created  * latest activity  # both. The space between is not measured work.", width).map((line) => paint.fg("dim", line))],
    };
  }
}
