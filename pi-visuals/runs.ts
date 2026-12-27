/** Observed Bash tool calls: bounded output tails and final results. Never runs or replaces anything. */

export type RunStatus = "pending" | "running" | "passed" | "failed" | "not run";

export interface CheckRun {
  id: string;
  /** Set when another tool, such as a script, made the call. */
  parentId?: string;
  command: string;
  status: RunStatus;
  startedAt: number;
  durationMs?: number;
  /** Only what the tool reported; an error without one has no exit code here. */
  exitCode?: number;
  truncated: boolean;
  /** Latest snapshot of the output tail. */
  text: string;
}

const MAX_RUNS = 50;
const MAX_TEXT_BYTES = 64 * 1024;

const finished = (run: CheckRun): boolean => run.status !== "pending" && run.status !== "running";

/** Text of a tool result or partial result. */
export function resultText(result: unknown): string | undefined {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  return content.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n");
}

export class CheckRuns {
  private readonly runs = new Map<string, CheckRun>();

  /** In the order the calls started. */
  list(): CheckRun[] {
    return [...this.runs.values()];
  }

  start(id: string, command: string, now: number, parentId?: string): void {
    this.runs.set(id, {
      id,
      ...(parentId === undefined ? {} : { parentId }),
      command,
      status: "pending",
      startedAt: now,
      truncated: false,
      text: "",
    });
    this.trim();
  }

  /** Keeps the calls started last, and older ones that still run. */
  private trim(): void {
    let surplus = this.runs.size - MAX_RUNS;
    for (const [id, run] of this.runs) {
      if (surplus-- <= 0) break;
      if (finished(run)) this.runs.delete(id);
    }
  }

  /** Updates are snapshots of the tail, so they replace the text. Anything after the end is ignored. */
  update(id: string, partial: unknown): void {
    const run = this.runs.get(id);
    if (!run || finished(run)) return;
    run.status = "running";
    this.setText(run, resultText(partial));
  }

  /** Records the exit code when the tool reported a valid one. */
  result(id: string, structured: unknown): void {
    const run = this.runs.get(id);
    if (!run || typeof structured !== "object" || structured === null) return;
    const { exit_code: exitCode, truncated } = structured as { exit_code?: unknown; truncated?: unknown };
    if (Number.isInteger(exitCode)) run.exitCode = exitCode as number;
    if (truncated === true) run.truncated = true;
  }

  end(id: string, end: { isError: boolean; durationMs?: number | undefined; result?: unknown }): void {
    const run = this.runs.get(id);
    if (!run || finished(run)) return;
    // Pi leaves the duration out when the tool never executed, for example when a handler blocked it.
    run.status = !end.isError ? "passed" : end.durationMs === undefined ? "not run" : "failed";
    if (end.durationMs !== undefined) run.durationMs = end.durationMs;
    this.setText(run, resultText(end.result));
    this.trim();
  }

  private setText(run: CheckRun, text: string | undefined): void {
    if (text === undefined) return;
    run.text = lastBytes(text, MAX_TEXT_BYTES);
    if (run.text.length < text.length) run.truncated = true;
  }
}

function lastBytes(text: string, limit: number): string {
  // A UTF-16 unit takes at most three bytes in UTF-8.
  if (text.length * 3 <= limit) return text;
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let start = bytes.length - limit;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  const whole = Math.floor(seconds);
  if (whole < 60) return `${whole}s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return `${minutes}m${String(whole % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}
