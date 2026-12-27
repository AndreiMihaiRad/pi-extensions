/** Fits Mermaid diagrams into a width by trying the perpendicular direction. */
import { type MermaidArt, render } from "lovely-mermaid";

export interface FittedMermaid {
  /** Absent when only the source can be shown. */
  art?: MermaidArt;
  note?: string;
}

const PERPENDICULAR: Record<string, string> = { LR: "TD", RL: "BT", TD: "LR", TB: "LR", BT: "RL" };

/** Changes only the direction in a flowchart's header line, never labels or edge text. */
export function turnFlowchart(source: string): string | undefined {
  const lines = source.split("\n");
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, at) => at > 0 && line.trim() === "---");
    if (end < 0) return undefined;
    i = end + 1;
  }
  while (i < lines.length && /^\s*(%%.*)?$/.test(lines[i]!)) i++;
  const header = /^(\s*(?:flowchart|graph))(?:[ \t]+(LR|RL|TD|TB|BT)(?=\s|;|$))?(?=\s|;|$)/.exec(lines[i] ?? "");
  // Subgraphs carry directions of their own.
  if (!header || /(^|[\n;])[ \t]*subgraph\b/.test(source)) return undefined;
  lines[i] = `${header[1]} ${PERPENDICULAR[header[2] ?? "TD"]}${lines[i]!.slice(header[0].length)}`;
  return lines.join("\n");
}

/** Every word of every label, regardless of where the layout put it. */
function labelWords(art: MermaidArt): string {
  const labels = art.styled.flat().filter((span) => span.role === "text" || span.role === "edgeLabel");
  return labels.flatMap((span) => span.text.split(/\s+/)).filter((word) => word !== "").sort().join("\n");
}

function draw(source: string): MermaidArt | undefined {
  try {
    return render(source) ?? undefined;
  } catch {
    return undefined;
  }
}

export function fitMermaid(source: string, columns: number): FittedMermaid {
  const art = draw(source);
  if (!art) return { note: "This diagram cannot be drawn in the terminal" };
  const warning = art.warnings[0];
  if (art.width <= columns) return warning ? { art, note: `Incomplete: ${warning}` } : { art };
  const turned = warning ? undefined : turnFlowchart(source);
  const retry = turned === undefined ? undefined : draw(turned);
  if (retry && retry.width <= columns && retry.warnings.length === 0 && labelWords(retry) === labelWords(art)) {
    return { art: retry, note: "Direction changed to fit the width" };
  }
  return { note: `Needs ${art.width} columns, ${columns} available` };
}
