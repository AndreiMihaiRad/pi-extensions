/**
 * Edits of finished subagents, read from the session files pi-subagents reports for them. The files are
 * only ever read and parsed as text: `SessionManager` can rewrite what it opens.
 */
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { type AgentStatus, record, records, text, time } from "./agents.ts";
import { type Edit, editPatch, groupEdits, type PromptChanges, toEdit } from "./changes.ts";

/** A child that pi-subagents reported as finished, and what tells it apart within its run. */
export interface FinishedChild {
  sessionFile: string;
  runId: string;
  childRunId?: string;
  /** Workflow key. */
  step?: string;
  index?: number;
  /** The run has no other child, so it can stand for this one. */
  alone: boolean;
  agent: string;
  status: AgentStatus;
  finishedAt: number;
}

export interface ChildChanges extends Pick<PromptChanges, "files" | "added" | "removed"> {
  id: string;
  at: number;
  child: FinishedChild;
  /** The child's directory, when it is not in the main session's checkout. */
  otherCheckout?: string;
  /** Set when the file could not be used, so the edits are unknown. `bytes` is set when it is too large. */
  problem?: { bytes?: number };
}

/** The largest child file seen was 4 MB. Parsing blocks the terminal, and takes a few times the size in memory. */
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 50;
/** Budget for the patches of all children: characters of patch text plus a charge per edit. */
const MAX_PATCHES = 8_000_000;
const EDIT_CHARGE = 500;

// --- What pi-subagents reports ----------------------------------------------

/** Statuses of `results[]` in `subagent:async-complete`; `running` and `detached` are not finished. */
const RESULT_STATUS: Record<string, AgentStatus> = { completed: "done", failed: "failed", paused: "paused", stopped: "stopped" };
/** States of `workflowChildren.children[]` that are finished. */
const CHILD_STATE: Record<string, AgentStatus> = { ...RESULT_STATUS, rejected: "failed" };

function lookup(statuses: Record<string, AgentStatus>, value: unknown): AgentStatus | undefined {
  return typeof value === "string" && Object.hasOwn(statuses, value) ? statuses[value] : undefined;
}

type Found = Omit<FinishedChild, "sessionFile" | "childRunId" | "step" | "index"> & {
  file: unknown;
  childRunId?: unknown;
  step?: unknown;
  index?: unknown;
};

function child({ file, childRunId, step, index, ...rest }: Found): FinishedChild[] {
  const sessionFile = text(file);
  if (!sessionFile || !isAbsolute(sessionFile)) return [];
  const runId = text(childRunId);
  const key = text(step);
  return [{
    ...rest,
    sessionFile,
    ...(runId === undefined ? {} : { childRunId: runId }),
    ...(key === undefined ? {} : { step: key }),
    ...(typeof index === "number" ? { index } : {}),
    alone: rest.alone && runId === undefined && key === undefined,
  }];
}

/** `subagent:async-complete`: `results[].sessionPath`. */
export function asyncChildren(payload: unknown, now: number): FinishedChild[] {
  const event = record(payload);
  const runId = text(event?.runId) ?? text(event?.id);
  if (!event || !runId) return [];
  const rows = records(event.results);
  const finishedAt = time(event.timestamp) ?? now;
  return rows.flatMap((row) => {
    const status = lookup(RESULT_STATUS, row.status);
    if (!status) return [];
    return child({
      file: row.sessionPath,
      runId,
      childRunId: row.runId,
      step: row.workflowKey,
      index: row.index,
      alone: rows.length === 1,
      agent: text(row.agent) ?? "agent",
      status,
      finishedAt,
    });
  });
}

/** `subagent:foreground-complete`: a child whose foreground call had already ended, because it was detached. */
export function detachedChild(payload: unknown, now: number): FinishedChild[] {
  const event = record(payload);
  const runId = text(event?.runId);
  const status = event?.state === "complete" ? "done" : lookup(RESULT_STATUS, event?.state);
  if (!event || !runId || !status) return [];
  return child({
    file: event.sessionFile,
    runId,
    index: event.taskIndex,
    alone: event.mode === "single",
    agent: text(event.agent) ?? "agent",
    status,
    finishedAt: time(event.timestamp) ?? now,
  });
}

/** `details` of a finished foreground call: `results[].sessionFile` and `workflowChildren.children[].sessionFile`. */
export function foregroundChildren(details: unknown, now: number): FinishedChild[] {
  const raw = record(details);
  const summary = record(raw?.workflowChildren);
  const workflowId = summary?.version === 1 ? text(summary.workflowRunId) : undefined;
  const found = !workflowId
    ? []
    : records(summary!.children).flatMap((row) => {
        const status = lookup(CHILD_STATE, row.state);
        if (!status) return [];
        return child({
          file: row.sessionFile,
          runId: workflowId,
          childRunId: row.runId,
          step: row.childId,
          alone: false,
          agent: text(row.agent) ?? text(row.childId) ?? "agent",
          status,
          finishedAt: now,
        });
      });
  const runId = text(raw?.runId);
  if (runId) {
    const rows = records(raw?.results);
    for (const row of rows) {
      // The progress of an interrupted child still says that it runs.
      const ended = row.interrupted === true || row.stopped === true || record(row.progress)?.status !== "running";
      if (row.detached === true || !ended) continue;
      let status: AgentStatus = row.exitCode === 0 ? "done" : "failed";
      if (row.interrupted === true) status = "paused";
      if (row.stopped === true) status = "stopped";
      found.push(...child({
        file: row.sessionFile,
        runId,
        childRunId: row.runId,
        step: row.workflowKey,
        index: row.index,
        alone: rows.length === 1,
        agent: text(row.agent) ?? "agent",
        status,
        finishedAt: now,
      }));
    }
  }
  // A workflow reports a child in both lists.
  return found.filter((one, i) => found.findIndex((other) => other.sessionFile === one.sessionFile) === i);
}

const WORKING: ReadonlySet<unknown> = new Set(["queued", "pending", "running"]);

/**
 * A failed or interrupted call ends with empty `details`, so its last update has to serve. When the final
 * `details` report no children, the update is returned in their shape, and what it still shows as working
 * was cut off with the call. Detached children stay detached: they run on in the background.
 */
export function endDetails(final: unknown, lastUpdate: unknown): unknown {
  const last = record(lastUpdate);
  if (!last || reportsChildren(final)) return final;
  const snapshots = records(last.results);
  const summary = record(last.workflowChildren);
  return {
    mode: last.mode,
    runId: last.runId,
    // Single runs report their child in `progress`, which is where the update has its session file.
    results: records(last.progress).map((row) => {
      const snapshot = snapshots.find((one) => one.index === row.index);
      return {
        index: row.index,
        agent: row.agent,
        sessionFile: row.sessionFile,
        exitCode: row.status === "completed" ? 0 : 1,
        interrupted: snapshot?.interrupted === true,
        stopped: snapshot?.stopped === true || WORKING.has(row.status),
        detached: row.status === "detached" || snapshot?.detached === true,
      };
    }),
    ...(summary
      ? {
          workflowChildren: {
            ...summary,
            workflowState: WORKING.has(summary.workflowState) ? "failed" : summary.workflowState,
            children: records(summary.children).map((row) => (WORKING.has(row.state) ? { ...row, state: "stopped" } : row)),
          },
        }
      : {}),
  };
}

/** Whether `details` name any child, finished or not. */
export function reportsChildren(details: unknown): boolean {
  const raw = record(details);
  return records(raw?.results).length > 0 || records(raw?.progress).length > 0 || records(record(raw?.workflowChildren)?.children).length > 0;
}

// --- The child's session ----------------------------------------------------

export interface ChildSession {
  cwd: string;
  /** Edits not read before, with paths relative to `cwd` when inside it. */
  edits: Edit[];
  /** Entry IDs of those edits. */
  ids: string[];
}

function shownPath(path: string, cwd: string): string {
  const absolute = resolve(cwd, path);
  const inside = relative(cwd, absolute);
  return inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? absolute : inside;
}

/** `undefined` when the text is not a session. Entries older than the header are a fork's copy of its parent. */
export function childSession(content: string, seen: ReadonlySet<string>): ChildSession | undefined {
  const [first, ...entries] = parseSessionEntries(content) as unknown[];
  const header = record(first);
  const cwd = text(header?.cwd);
  const since = Date.parse(String(header?.timestamp));
  if (header?.type !== "session" || !cwd || Number.isNaN(since)) return undefined;
  const paths = new Map<unknown, string>();
  const edits: Edit[] = [];
  const ids: string[] = [];
  for (const value of entries) {
    const entry = record(value);
    if (entry?.type !== "message" || !(Date.parse(String(entry.timestamp)) >= since)) continue;
    const message = record(entry.message);
    if (message?.role === "assistant") {
      for (const part of records(message.content)) {
        const path = text(record(part.arguments)?.path);
        if (part.type === "toolCall" && path) paths.set(part.id, path);
      }
    } else if (message?.role === "toolResult") {
      const id = text(entry.id);
      if (!id || seen.has(id)) continue;
      const patch = editPatch(String(message.toolName), message.isError === true, message.details);
      if (patch === undefined) continue;
      ids.push(id);
      const path = paths.get(message.toolCallId);
      edits.push(toEdit(path === undefined ? "(unknown path)" : shownPath(path, cwd), patch));
    }
  }
  return { cwd, edits, ids };
}

/** Never reads more than the limit, even from a file that is still growing. */
async function readCapped(path: string): Promise<{ content: string } | { bytes: number }> {
  // Without O_NONBLOCK, opening a pipe would wait for a writer.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a file");
    if (info.size > MAX_FILE_BYTES) return { bytes: info.size };
    const buffer = Buffer.alloc(info.size);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { content: buffer.toString("utf8", 0, filled) };
  } finally {
    await handle.close();
  }
}

/** The directory holding the nearest `.git`; `null` when the directory is gone. */
async function checkoutRoot(dir: string): Promise<string | null | undefined> {
  let at: string;
  try {
    at = await realpath(dir);
  } catch {
    return null;
  }
  for (;;) {
    try {
      await stat(join(at, ".git"));
      return at;
    } catch {
      const up = dirname(at);
      if (up === at) return undefined;
      at = up;
    }
  }
}

// --- Entries ----------------------------------------------------------------

interface Stored {
  order: number;
  at: number;
  child: FinishedChild;
  cwd: string;
  edits: Edit[];
  otherCheckout?: string;
  problem?: { bytes?: number };
}

export class ChildEdits {
  private entries: Stored[] = [];
  /** Entry IDs of the edits already read, per session file. Kept for the whole session, since any child can be resumed. */
  private readonly seen = new Map<string, Set<string>>();
  /** One read at a time: reads of a file cannot race, and only one file is in memory. */
  private reading: Promise<void> = Promise.resolve();
  private requested = 0;
  private closed = false;
  private readonly cwd: string;
  private readonly changed: () => void;

  constructor(cwd: string, changed: () => void) {
    this.cwd = cwd;
    this.changed = changed;
  }

  /** Reads the children's files. Resolves when they are read, and never rejects. */
  add(children: readonly FinishedChild[]): Promise<void> {
    for (const one of children) {
      const order = this.requested++;
      this.reading = this.reading.then(() => this.read(one, order)).catch(() => {});
    }
    return this.reading;
  }

  /** The session is over; reads that still run are ignored. */
  close(): void {
    this.closed = true;
  }

  /** By finish time. */
  list(): ChildChanges[] {
    return this.entries.map(({ order, at, child, cwd, edits, otherCheckout, problem }) => ({
      id: `child:${order}`,
      at,
      child,
      ...(otherCheckout === undefined ? {} : { otherCheckout }),
      ...(problem === undefined ? {} : { problem }),
      ...groupEdits(edits, cwd),
    }));
  }

  private async read(child: FinishedChild, order: number): Promise<void> {
    if (this.closed) return;
    const file = resolve(child.sessionFile);
    const seen = this.seen.get(file) ?? new Set<string>();
    let session: ChildSession | undefined;
    let problem: { bytes?: number } = {};
    let otherCheckout: string | undefined;
    try {
      const read = await readCapped(file);
      if ("bytes" in read) problem = { bytes: read.bytes };
      else session = childSession(read.content, seen);
      if (session && session.edits.length > 0) {
        const theirs = await checkoutRoot(session.cwd);
        if (theirs === null || theirs !== (await checkoutRoot(this.cwd))) otherCheckout = session.cwd;
      }
    } catch (error) {
      // Never written, because the child stopped before its first reply: it has no edits.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      session = undefined;
    }
    if (this.closed) return;
    const failed = this.entries.find((entry) => entry.problem && resolve(entry.child.sessionFile) === file);
    const stored = { order, at: child.finishedAt, child };
    if (!session) {
      // A repeated event must not move the entry that is already there.
      if (failed) failed.problem = problem;
      else this.insert({ ...stored, cwd: this.cwd, edits: [], problem });
    } else {
      if (failed) this.entries.splice(this.entries.indexOf(failed), 1);
      for (const id of session.ids) seen.add(id);
      if (seen.size > 0) this.seen.set(file, seen);
      if (session.edits.length > 0) {
        this.insert({ ...stored, cwd: session.cwd, edits: session.edits, ...(otherCheckout === undefined ? {} : { otherCheckout }) });
      }
    }
    this.changed();
  }

  private insert(entry: Stored): void {
    this.entries.push(entry);
    this.entries.sort((a, b) => a.at - b.at || a.order - b.order);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    // The latest children keep their patches.
    let spent = 0;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      for (const edit of this.entries[i]!.edits) {
        spent += EDIT_CHARGE + (edit.patch?.length ?? 0);
        if (spent > MAX_PATCHES) delete edit.patch;
      }
    }
  }
}

/** Prompts keep their order; each child goes before the first prompt submitted after it finished. */
export function byTime<P extends { at?: number }, C extends { at: number }>(prompts: readonly P[], children: readonly C[]): (P | C)[] {
  const merged: (P | C)[] = [];
  let next = 0;
  for (const prompt of prompts) {
    while (next < children.length && children[next]!.at < (prompt.at ?? 0)) merged.push(children[next++]!);
    merged.push(prompt);
  }
  return [...merged, ...children.slice(next)];
}
