/**
 * Recorded edit activity: successful `edit` results on the active branch, grouped by prompt and path.
 * This is churn, not a Git diff: editing a line and restoring it counts twice, and shell or external
 * writes are not seen.
 */
import { resolve } from "node:path";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

export interface Edit {
  path: string;
  added: number;
  removed: number;
  /** Absent when it was dropped to bound memory. The counts stay. */
  patch?: string;
}
export interface FileChange {
  path: string;
  added: number;
  removed: number;
  patches: string[];
  /** Some of the counted edits no longer have their patch. */
  partial: boolean;
}
export interface PromptChanges {
  /** Entry ID of the user message, or "start" for edits before the first one. */
  id: string;
  prompt: string;
  /** When the prompt was submitted. */
  at?: number;
  files: FileChange[];
  added: number;
  removed: number;
}

export const CHANGE_BAR = 8;
const MAX_OBSERVED = 5000;
/** Budget for edits that the session file does not hold: characters of patch text plus a charge per edit. */
const MAX_NESTED = 8_000_000;
const EDIT_CHARGE = 500;
/** Files counted one by one once the budget is spent; the rest are counted together. */
const MAX_COUNTED_FILES = 2000;

/** Counts hunk lines by the lengths in each header, so content such as `--- x` is not taken for a file header. */
export function countPatch(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (oldLeft <= 0 && newLeft <= 0) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        oldLeft = Number(hunk[1] ?? 1);
        newLeft = Number(hunk[2] ?? 1);
      }
    } else if (line.startsWith("+")) {
      added++;
      newLeft--;
    } else if (line.startsWith("-")) {
      removed++;
      oldLeft--;
    } else if (!line.startsWith("\\")) {
      oldLeft--;
      newLeft--;
    }
  }
  return { added, removed };
}

export function toEdit(path: string, patch: string): Edit {
  return { path, patch, ...countPatch(patch) };
}

export function groupEdits(edits: readonly Edit[], cwd: string): Pick<PromptChanges, "files" | "added" | "removed"> {
  const files = new Map<string, FileChange>();
  let added = 0;
  let removed = 0;
  for (const edit of edits) {
    const key = resolve(cwd, edit.path);
    let file = files.get(key);
    if (!file) files.set(key, (file = { path: edit.path, added: 0, removed: 0, patches: [], partial: false }));
    file.added += edit.added;
    file.removed += edit.removed;
    if (edit.patch === undefined) file.partial = true;
    else file.patches.push(edit.patch);
    added += edit.added;
    removed += edit.removed;
  }
  return { files: [...files.values()], added, removed };
}

/** Cells for one file, scaled to the largest file and split between additions and deletions. */
export function changeBar(file: { added: number; removed: number }, maxChurn: number): { plus: number; minus: number } {
  const churn = file.added + file.removed;
  if (churn === 0 || maxChurn === 0) return { plus: 0, minus: 0 };
  const cells = Math.max(1, Math.round((CHANGE_BAR * churn) / maxChurn));
  const plus = Math.round((cells * file.added) / churn);
  return { plus, minus: cells - plus };
}

/** What only live events carry: the paths tools really used, and edits made by scripts inside another call. */
export class ObservedEdits {
  private readonly paths = new Map<string, string>();
  private readonly parents = new Map<string, string>();
  private readonly nested = new Map<string, Edit[]>();
  private readonly countsOnly = new Map<string, Edit>();
  private spent = 0;

  started(id: string, parentId: string | undefined): void {
    if (parentId !== undefined) remember(this.parents, id, parentId);
  }

  finished(id: string, parentId: string | undefined, edit: Edit): void {
    if (parentId === undefined) {
      remember(this.paths, id, edit.path);
      return;
    }
    let root = parentId;
    for (let next = this.parents.get(root); next !== undefined; next = this.parents.get(root)) root = next;
    let edits = this.nested.get(root);
    if (!edits) this.nested.set(root, (edits = []));
    this.spent += EDIT_CHARGE + (edit.patch?.length ?? 0);
    if (this.spent <= MAX_NESTED) {
      edits.push(edit);
      return;
    }
    // Out of room: one entry per file keeps the totals right without the patches.
    const known = this.countsOnly.has(`${root}\0${edit.path}`);
    const path = known || this.countsOnly.size < MAX_COUNTED_FILES ? edit.path : "(more files)";
    const key = `${root}\0${path}`;
    const total = this.countsOnly.get(key);
    if (total) {
      total.added += edit.added;
      total.removed += edit.removed;
      return;
    }
    const counts = { path, added: edit.added, removed: edit.removed };
    this.countsOnly.set(key, counts);
    edits.push(counts);
  }

  pathOf(id: string): string | undefined {
    return this.paths.get(id);
  }

  within(id: string): readonly Edit[] {
    return this.nested.get(id) ?? [];
  }
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value);
  if (map.size > MAX_OBSERVED) map.delete(map.keys().next().value!);
}

/** The patch of a successful edit result. */
export function editPatch(toolName: string, isError: boolean, details: unknown): string | undefined {
  const patch = (details as { patch?: unknown } | null | undefined)?.patch;
  return toolName === "edit" && !isError && typeof patch === "string" ? patch : undefined;
}

function promptText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => (part?.type === "text" ? [String(part.text)] : [])).join(" ");
}

/** Results never change once recorded, and the viewer asks again after every event. */
const counted = new WeakMap<SessionMessageEntry, { added: number; removed: number }>();

function countOnce(entry: SessionMessageEntry, patch: string): { added: number; removed: number } {
  let count = counted.get(entry);
  if (!count) counted.set(entry, (count = countPatch(patch)));
  return count;
}

/** Prompts of the active branch that recorded edits, oldest first. */
export function collectChanges(branch: readonly SessionEntry[], observed: ObservedEdits, cwd: string): PromptChanges[] {
  const groups: { id: string; prompt: string; at: number; edits: Edit[] }[] = [{ id: "start", prompt: "", at: 0, edits: [] }];
  const paths = new Map<string, string>();
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") {
      groups.push({ id: entry.id, prompt: promptText(message.content), at: Date.parse(entry.timestamp) || 0, edits: [] });
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type !== "toolCall") continue;
        const path = (part.arguments as { path?: unknown } | undefined)?.path;
        if (typeof path === "string") paths.set(part.id, path);
      }
    } else if (message.role === "toolResult") {
      const edits = groups.at(-1)!.edits;
      const nested = observed.within(message.toolCallId);
      const patch = editPatch(message.toolName, message.isError, message.details);
      // A call that made its own edits may repeat them in its summary, so count one or the other.
      for (const edit of nested) edits.push(edit);
      if (nested.length === 0 && patch !== undefined) {
        const path = observed.pathOf(message.toolCallId) ?? paths.get(message.toolCallId) ?? "(unknown path)";
        edits.push({ path, patch, ...countOnce(entry, patch) });
      }
    }
  }
  return groups
    .filter((group) => group.edits.length > 0)
    .map(({ id, prompt, at, edits }) => ({ id, prompt, at, ...groupEdits(edits, cwd) }));
}
