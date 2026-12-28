/**
 * pi-session-usage — `/session-usage` prints the current session's cache hit rate and recorded cost.
 *
 * Read-only: it sums the usage Pi already recorded and makes no network or model call.
 */
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

export function summarizeSessionUsage(entries: readonly SessionEntry[]) {
  let promptTokens = 0;
  let cacheRead = 0;
  let cost = 0;

  // Match /session accounting: all branches, including history removed from context.
  for (const entry of entries) {
    let usage: Usage | undefined;
    if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
      usage = entry.usage;
    } else if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
      usage = entry.message.usage;
    }
    if (!usage) continue;
    promptTokens += usage.input + usage.cacheRead + usage.cacheWrite;
    cacheRead += usage.cacheRead;
    cost += usage.cost.total;
  }

  return { promptTokens, cacheRead, cost };
}

export function formatSessionUsage(totals: ReturnType<typeof summarizeSessionUsage>): string {
  const rate = totals.promptTokens > 0 ? `${((totals.cacheRead / totals.promptTokens) * 100).toFixed(1)}%` : "N/A";
  return [
    `Cache hit rate: ${rate}`,
    `Recorded cost: $${totals.cost.toFixed(4)} USD`,
    "Pi's recorded estimate; not a subscription invoice.",
  ].join("\n");
}

export default function sessionUsageExtension(pi: ExtensionAPI) {
  pi.registerCommand("session-usage", {
    description: "Show current-session cache hit rate and recorded cost",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      ctx.ui.notify(formatSessionUsage(summarizeSessionUsage(ctx.sessionManager.getEntries())), "info");
    },
  });
}
