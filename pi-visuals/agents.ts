/**
 * Subagent runs as reported by pi-subagents over `pi.events`. Facts it does not report stay absent:
 * a run without a creation time is untimed, and time between markers is not measured work.
 */

export type AgentStatus = "queued" | "running" | "stopping" | "paused" | "done" | "partial" | "failed" | "stopped";

export interface AgentRun {
  id: string;
  name: string;
  parentId?: string;
  status: AgentStatus;
  createdAt?: number;
  lastAt?: number;
}

const MAX_RUNS = 200;
const FINAL: ReadonlySet<AgentStatus> = new Set(["done", "partial", "failed", "stopped"]);
const STATUS: Record<string, AgentStatus> = {
  queued: "queued",
  pending: "queued",
  running: "running",
  started: "running",
  detached: "running",
  stopping: "stopping",
  paused: "paused",
  complete: "done",
  completed: "done",
  partial: "partial",
  failed: "failed",
  rejected: "failed",
  aborted: "stopped",
  stopped: "stopped",
};

type Raw = Record<string, unknown>;
export const record = (value: unknown): Raw | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : undefined;
export const records = (value: unknown): Raw[] =>
  Array.isArray(value) ? value.map(record).filter((item) => item !== undefined) : [];
export const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);
export const time = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const statusOf = (value: unknown): AgentStatus | undefined =>
  typeof value === "string" && Object.hasOwn(STATUS, value) ? STATUS[value] : undefined;

/** Where a status comes from. Only an outcome is final: progress can say `completed` and still be rejected. */
type Source = "outcome" | "hint";

interface Observation {
  name?: string | undefined;
  parentId?: string | undefined;
  status?: AgentStatus | undefined;
  createdAt?: number | undefined;
  activityAt?: number | undefined;
}

export class AgentRuns {
  private readonly runs = new Map<string, AgentRun>();
  /** Runs whose final status came from an outcome. */
  private readonly settled = new Set<string>();
  /** Workflow step to the run that carries it out; reports name the run only some of the time. */
  private readonly stepRuns = new Map<string, string>();
  /** Start times of subagent tool calls. Foreground groups and workflows use the call's ID as run ID. */
  private readonly callStarts = new Map<string, number>();

  /** Parents before their children, otherwise in the order they were first seen. */
  list(): (AgentRun & { depth: number })[] {
    const all = [...this.runs.values()];
    const result: (AgentRun & { depth: number })[] = [];
    const seen = new Set<string>();
    const visit = (run: AgentRun, depth: number): void => {
      if (seen.has(run.id)) return;
      seen.add(run.id);
      result.push({ ...run, depth });
      for (const child of all) if (child.parentId === run.id) visit(child, depth + 1);
    };
    for (const run of all) if (run.parentId === undefined || !this.runs.has(run.parentId)) visit(run, 0);
    for (const run of all) visit(run, 0);
    return result;
  }

  /** The listed run that a finished child is, so that other views name it the same way. */
  childRun(child: { runId: string; childRunId?: string; step?: string; index?: number; alone: boolean }): AgentRun | undefined {
    const { runId, childRunId, step, index, alone } = child;
    const placeholder = step === undefined ? undefined : `${runId}/${step}`;
    const ids = [
      childRunId,
      placeholder && (this.stepRuns.get(placeholder) ?? placeholder),
      // Steps of foreground groups and of background runs.
      ...(index === undefined ? [] : [`${runId}#${index}`, `${runId}/step:${index}`]),
      alone ? runId : undefined,
    ];
    return ids.map((id) => (id === undefined ? undefined : this.runs.get(id))).find((run) => run !== undefined);
  }

  private forget(id: string): void {
    this.runs.delete(id);
    this.settled.delete(id);
  }

  /** The ID for a step of a run: its own run when known, otherwise a placeholder under the parent. */
  private stepId(parentId: string, step: string, runId: string | undefined): string {
    const placeholder = `${parentId}/${step}`;
    if (runId === undefined) return this.stepRuns.get(placeholder) ?? placeholder;
    this.stepRuns.set(placeholder, runId);
    if (this.stepRuns.size > MAX_RUNS) this.stepRuns.delete(this.stepRuns.keys().next().value!);
    this.forget(placeholder);
    return runId;
  }

  /** The workflow a run event names, noting which step the run carries out. */
  private workflowOf(event: Raw, id: string): string | undefined {
    const parentId = text(event.parentWorkflowRunId);
    const step = text(event.workflowKey);
    if (parentId && step) this.stepId(parentId, step, id);
    return parentId;
  }

  private observe(id: string, seen: Observation, source: Source = "outcome"): void {
    let run = this.runs.get(id);
    if (!run) {
      run = { id, name: seen.name ?? "agent", status: seen.status ?? "running" };
      const calledAt = this.callStarts.get(id);
      if (calledAt !== undefined) run.createdAt = calledAt;
      this.runs.set(id, run);
      if (this.runs.size > MAX_RUNS) this.forget(this.runs.keys().next().value!);
    }
    if (seen.name !== undefined) run.name = seen.name;
    if (seen.parentId !== undefined && seen.parentId !== id) run.parentId = seen.parentId;
    // Events can repeat or arrive late; a final outcome stands.
    if (seen.status !== undefined && !this.settled.has(id)) {
      run.status = seen.status;
      if (source === "outcome" && FINAL.has(seen.status)) this.settled.add(id);
    }
    if (seen.createdAt !== undefined) run.createdAt = Math.min(run.createdAt ?? Infinity, seen.createdAt);
    // Activity seen before the start was known can turn out to precede it.
    if (run.lastAt !== undefined && run.lastAt < (run.createdAt ?? 0)) delete run.lastAt;
    const at = seen.activityAt;
    if (at !== undefined && at >= (run.createdAt ?? 0) && at > (run.lastAt ?? 0)) run.lastAt = at;
  }

  /** A subagent tool call started. It becomes a run only when it reports one under its own ID. */
  callStarted(id: string, now: number): void {
    this.callStarts.set(id, now);
    if (this.callStarts.size > MAX_RUNS) this.callStarts.delete(this.callStarts.keys().next().value!);
  }

  /** `subagent:async-started` */
  asyncStarted(payload: unknown, now: number): void {
    const event = record(payload);
    const id = text(event?.id);
    if (!event || !id) return;
    const agents = Array.isArray(event.agents) ? event.agents.length : 0;
    const mode = text(event.mode);
    const name = agents > 1 || !text(event.agent) ? (mode ?? "run") : text(event.agent);
    const parentId = this.workflowOf(event, id);
    this.observe(id, { name, parentId, status: "running", createdAt: now, activityAt: now });
  }

  /** `subagent:async-complete` */
  asyncComplete(payload: unknown, now: number): void {
    const event = record(payload);
    const id = text(event?.runId) ?? text(event?.id);
    if (!event || !id) return;
    const status = statusOf(event.state) ?? (event.success === true ? "done" : event.success === false ? "failed" : undefined);
    this.observe(id, {
      name: this.runs.has(id) ? undefined : text(event.agent),
      parentId: this.workflowOf(event, id),
      status,
      activityAt: time(event.timestamp) ?? now,
    });
  }

  /** `subagent:child-status`: a hint. `stopped` only says the child ended, so the result decides how. */
  childStatus(payload: unknown): void {
    const event = record(payload);
    const id = text(event?.childRunId);
    if (!event || !id) return;
    const at = time(event.ts);
    const parentId = text(event.runId);
    const step = text(event.workflowKey) ?? text(event.childId);
    if (parentId && step) this.stepId(parentId, step, id);
    this.observe(id, {
      name: text(event.agent),
      parentId,
      status: event.status === "stopped" ? undefined : statusOf(event.status),
      createdAt: event.status === "started" ? at : undefined,
      activityAt: at,
    });
  }

  /** `task:subagent:lifecycle`: foreground runs. */
  foreground(payload: unknown, now: number): void {
    const event = record(payload);
    const id = text(event?.id);
    if (!event || !id) return;
    this.observe(id, {
      name: text(event.agent),
      parentId: this.workflowOf(event, id),
      status: statusOf(event.status),
      createdAt: event.status === "started" ? now : undefined,
      activityAt: now,
    });
  }

  /** `details` of a foreground subagent call, from its tool updates. Statuses here can still change. */
  progress(details: unknown): void {
    const raw = record(details);
    this.workflow(raw?.workflowChildren, "hint");
    const runId = text(raw?.runId);
    const rows = records(raw?.progress);
    if (!runId || rows.length === 0) return;
    if (rows.length === 1) {
      const row = rows[0]!;
      const seen = { name: text(row.agent), status: statusOf(row.status), activityAt: time(row.lastActivityAt) };
      this.observe(runId, seen, "hint");
      return;
    }
    this.observe(runId, { name: text(raw?.mode) }, "hint");
    for (const row of rows) {
      if (typeof row.index !== "number") continue;
      this.observe(`${runId}#${row.index}`, {
        name: text(row.agent),
        parentId: runId,
        status: statusOf(row.status),
        activityAt: time(row.lastActivityAt),
      }, "hint");
    }
    this.summarize(runId, "hint");
  }

  /** `details` of a finished foreground call. Groups have no lifecycle event, so this settles their children. */
  results(details: unknown): void {
    const raw = record(details);
    this.workflow(raw?.workflowChildren, "outcome");
    const runId = text(raw?.runId);
    if (!runId) return;
    let settled = false;
    for (const row of records(raw?.results)) {
      const id = `${runId}#${row.index}`;
      if (!this.runs.has(id) || row.detached === true) continue;
      let status: AgentStatus = row.exitCode === 0 ? "done" : "failed";
      if (row.interrupted === true) status = "paused";
      if (row.stopped === true) status = "stopped";
      this.observe(id, { status });
      settled = true;
    }
    if (settled) this.summarize(runId, "outcome");
  }

  /** `details.workflowChildren` (version 1) of a foreground workflow. */
  private workflow(payload: unknown, source: Source): void {
    const summary = record(payload);
    const workflowId = text(summary?.workflowRunId);
    if (!summary || summary.version !== 1 || !workflowId) return;
    this.observe(workflowId, { name: "workflow", status: statusOf(summary.workflowState) }, source);
    for (const child of records(summary.children)) {
      const step = text(child.childId);
      if (!step) continue;
      const id = this.stepId(workflowId, step, text(child.runId));
      const seen = {
        // Finished children are reported without their agent.
        name: text(child.agent) ?? (this.runs.has(id) ? undefined : step),
        parentId: workflowId,
        status: statusOf(child.state),
        activityAt: time(record(child.activity)?.lastActivityAt),
      };
      this.observe(id, seen, source);
    }
  }

  /** A foreground group has no status of its own. */
  private summarize(groupId: string, source: Source): void {
    const statuses = [...this.runs.values()].filter((run) => run.parentId === groupId).map((run) => run.status);
    const worst = (["running", "queued", "failed", "stopped", "paused", "partial"] as const).find((status) => statuses.includes(status));
    this.observe(groupId, { status: worst === "queued" ? "running" : (worst ?? "done") }, source);
  }

  /** `asyncSnapshot` (version 1) from the status RPC. */
  snapshot(payload: unknown): void {
    const snapshot = record(payload);
    if (snapshot?.version !== 1) return;
    const complete = record(snapshot.omitted)?.children === 0;
    for (const run of records(snapshot.runs)) {
      const seen = new Set<string>();
      this.node(run, undefined, seen);
      if (!complete) continue;
      // Planned steps lose their placeholder when they start under a run ID, or are never started.
      for (const { id, parentId } of [...this.runs.values()]) {
        if (parentId !== undefined && seen.has(parentId) && id.startsWith(`${parentId}/`) && !seen.has(id)) this.forget(id);
      }
    }
  }

  private node(node: Raw, parentId: string | undefined, seen: Set<string>): void {
    if (node.kind === "host-step") return;
    const own = text(node.id);
    if (!own) return;
    // Only steps have IDs that are local to their parent.
    const id = parentId !== undefined && node.kind === "step" ? this.stepId(parentId, own, text(node.runId)) : own;
    seen.add(id);
    const steps = records(node.children);
    this.observe(id, {
      name: text(node.agent) ?? (this.runs.has(id) ? undefined : text(node.label)),
      parentId,
      status: statusOf(node.state),
      createdAt: time(node.startedAt),
      activityAt: Math.max(time(record(node.activity)?.lastActivityAt) ?? 0, time(node.endedAt) ?? 0) || undefined,
    });
    // The only step of a plain run is the run itself.
    const only = steps.length === 1 ? steps[0]! : undefined;
    if (only && node.kind === "subagent" && only.kind === "step" && !text(only.runId)) {
      this.observe(id, { name: text(only.agent), activityAt: time(record(only.activity)?.lastActivityAt) });
      for (const child of records(only.children)) this.node(child, id, seen);
      return;
    }
    for (const step of steps) this.node(step, id, seen);
  }
}

export interface Axis {
  start: number;
  end: number;
}

export function timeAxis(runs: readonly AgentRun[]): Axis | undefined {
  const created = runs.flatMap((run) => run.createdAt ?? []);
  if (created.length === 0) return undefined;
  const start = Math.min(...created);
  return { start, end: Math.max(start, ...created, ...runs.flatMap((run) => run.lastAt ?? [])) };
}

/** `^` creation, `*` latest activity, `#` both in one cell. */
export function timeline(run: AgentRun, axis: Axis, columns: number): string {
  if (run.createdAt === undefined) return "untimed";
  const cell = (at: number): number =>
    axis.end === axis.start ? 0 : Math.round(((at - axis.start) / (axis.end - axis.start)) * (columns - 1));
  const from = cell(run.createdAt);
  if (run.lastAt === undefined || run.lastAt < run.createdAt) return `${" ".repeat(from)}^`;
  const to = cell(run.lastAt);
  return from === to ? `${" ".repeat(from)}#` : `${" ".repeat(from)}^${" ".repeat(to - from - 1)}*`;
}
