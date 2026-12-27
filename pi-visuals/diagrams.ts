/** Diagram sources in finished assistant replies on the active branch. */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { findFences } from "./fences.ts";

export interface Diagram {
  /** Stable across resizes and new messages: entry ID plus the diagram's position in the reply. */
  key: string;
  lang: "viz" | "mermaid";
  source: string;
  /** UTF-8 size as written. */
  bytes: number;
}

/** Entries never change once recorded, and the viewer asks again after every event. */
const found = new WeakMap<SessionEntry, Diagram[]>();

function extract(entry: SessionEntry): Diagram[] {
  if (entry.type !== "message" || entry.message.role !== "assistant") return [];
  const { content, stopReason } = entry.message;
  if (stopReason === "aborted" || stopReason === "error") return [];
  return content
    .flatMap((part) => (part.type === "text" ? findFences(part.text, ["viz", "mermaid"]) : []))
    .map((fence, i) => ({ key: `${entry.id}:${i}`, lang: fence.lang as Diagram["lang"], source: fence.body, bytes: fence.bytes }));
}

export function collectDiagrams(branch: readonly SessionEntry[]): Diagram[] {
  return branch.flatMap((entry) => {
    let diagrams = found.get(entry);
    if (!diagrams) {
      try {
        diagrams = extract(entry);
      } catch {
        // The lexer can overflow on deeply nested input. One such reply must not hide the others.
        diagrams = [];
      }
      found.set(entry, diagrams);
    }
    return diagrams;
  });
}
