/** Finds closed, top-level code fences in Markdown, and swaps `viz` ones for their drawing. */
import { Marked } from "@earendil-works/pi-tui";
import { drawViz, parseViz } from "./viz.ts";

const parser = new Marked();

export interface Fence {
  /** First word of the info string, lower case. */
  lang: string;
  /** The whole info string. */
  info: string;
  body: string;
  /** UTF-8 size of the body as written, before its indentation is removed. */
  bytes: number;
  /** Blank lines after the closing delimiter that belong to the same token. */
  trailing: string;
}

/** Marked also reports unclosed fences and indented code; only a genuine closing delimiter counts. */
export function parseFence(raw: string, crlf = false): Fence | undefined {
  const trailing = /\n*$/.exec(raw)![0];
  const lines = raw.slice(0, raw.length - trailing.length).split("\n");
  const open = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[0] ?? "");
  const close = lines.length > 1 ? /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines.at(-1)!) : null;
  if (!open || !close) return undefined;
  const marker = open[2]!;
  if (close[1]![0] !== marker[0] || close[1]!.length < marker.length) return undefined;
  const indent = new RegExp(`^ {0,${open[1]!.length}}`);
  const info = open[3]!.trim();
  const body = lines.slice(1, -1);
  return {
    info,
    lang: info.split(/\s+/, 1)[0]!.toLowerCase(),
    body: body.map((line) => line.replace(indent, "")).join("\n"),
    bytes: Buffer.byteLength(body.join(crlf ? "\r\n" : "\n"), "utf8"),
    trailing,
  };
}

/** Top-level blocks in order. Fences inside lists and quotes are left alone. */
function blocks(markdown: string): { raw: string; fence?: Fence }[] {
  // The lexer turns every line ending into \n, so sizes have to add the difference back.
  const crlf = markdown.includes("\r\n");
  return parser.lexer(markdown).map((token) => {
    const fence = token.type === "code" ? parseFence(token.raw, crlf) : undefined;
    return fence ? { raw: token.raw, fence } : { raw: token.raw };
  });
}

/** Lexing can be slow for unusual input, so skip replies without a matching fence line. */
function mentions(markdown: string, langs: readonly string[]): boolean {
  return new RegExp(`^ {0,3}(?:\`{3,}|~{3,})[ \\t]*(?:${langs.join("|")})(?=\\s|$)`, "im").test(markdown);
}

export function findFences(markdown: string, langs: readonly string[]): Fence[] {
  if (!mentions(markdown, langs)) return [];
  return blocks(markdown).flatMap(({ fence }) => (fence && langs.includes(fence.lang) ? [fence] : []));
}

function fenced(rows: readonly string[]): string {
  const longest = Math.max(0, ...rows.flatMap((row) => (row.match(/`+/g) ?? []).map((run) => run.length)));
  const marker = "`".repeat(Math.max(3, longest + 1));
  return [`${marker}text`, ...rows, marker].join("\n");
}

/** Replaces each drawable `viz` fence; everything else comes back unchanged. */
export function renderVizFences(markdown: string, columns: number): string {
  if (!mentions(markdown, ["viz"])) return markdown;
  const parts = blocks(markdown);
  // The lexer normalizes line endings. If it changed anything else, the spans cannot be trusted.
  if (parts.map((part) => part.raw).join("") !== markdown.replace(/\r\n|\r/g, "\n")) return markdown;
  let changed = false;
  const output = parts.map(({ raw, fence }) => {
    if (fence?.info !== "viz") return raw;
    const parsed = parseViz(fence.body, fence.bytes);
    const rows = parsed.ok ? drawViz(parsed.viz, columns) : undefined;
    if (!rows) return raw;
    changed = true;
    return fenced(rows) + fence.trailing;
  });
  return changed ? output.join("") : markdown;
}
