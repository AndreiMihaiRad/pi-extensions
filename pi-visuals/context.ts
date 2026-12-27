/** Wording for Pi's context estimate. */
import type { ContextUsage } from "@earendil-works/pi-coding-agent";

export const HIGH_PERCENT = 80;
const number = new Intl.NumberFormat("en-US");

export interface UsageSummary {
  text: string;
  high: boolean;
  /** 0 to 100, absent when unknown. */
  percent?: number;
}

export function describeUsage(usage: ContextUsage | undefined): UsageSummary {
  if (usage?.tokens == null || usage.percent == null) return { text: "Context estimate unavailable", high: false };
  const high = usage.percent >= HIGH_PERCENT;
  // Rounding must not make a value below the threshold look like it reached it.
  const rounded = usage.percent.toFixed(1);
  const percent = !high && Number(rounded) >= HIGH_PERCENT ? `<${HIGH_PERCENT}%` : `${rounded}%`;
  const text = `Context ~${number.format(usage.tokens)} / ${number.format(usage.contextWindow)} (${percent})`;
  return { text: high ? `${text} high` : text, high, percent: Math.min(100, Math.max(0, usage.percent)) };
}
