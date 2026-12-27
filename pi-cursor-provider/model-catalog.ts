// Pure model catalog policy: discovery normalization, cache parsing and
// freshness, context estimates, price lookup and Pi presentation. Routing stays
// in model-ids.ts; discovery I/O stays in proxy.ts; registration in index.ts.
import rawFallbackModels from "./cursor-models-raw.json" with { type: "json" };
import {
  buildEffortMap,
  canonicalModelId,
  parseModelId,
  type EffortMap,
} from "./model-ids.js";

// ── Catalog ──

export interface CursorModel {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

// Re-run discovery when the in-memory list is older than this, so long-lived
// processes pick up models Cursor adds mid-session.
export const MODEL_CACHE_TTL_MS = 30 * 60_000;

export function isModelCacheFresh(cachedAt: number, now = Date.now()): boolean {
  return now - cachedAt < MODEL_CACHE_TTL_MS;
}

/** Parse the on-disk cache; anything but a non-empty model list is ignored. */
export function parseModelCache(text: string): CursorModel[] | null {
  try {
    const parsed = JSON.parse(text) as {
      models?: CursorModel[];
    };
    return Array.isArray(parsed?.models) && parsed.models.length > 0
      ? parsed.models
      : null;
  } catch {
    return null;
  }
}

export function serializeModelCache(models: CursorModel[], savedAt = Date.now()): string {
  return JSON.stringify({ savedAt, models }, null, 2);
}

/**
 * Infer context window size from the model ID.
 *
 * Cursor's GetUsableModels RPC does not expose context window sizes, so we
 * derive them from known model families.  Update when new major versions ship.
 *
 * Sources:
 *  - Claude: platform.claude.ai/docs — claude-4.6-sonnet / claude-4.6-opus: native 1M context
 *    (GA Mar 2026), but Cursor enforces a 200k cap via ConversationTokenDetails.maxTokens.
 *    Registered at 200k to match Cursor's actual limit; all other Claude incl. 4.5, 4, Haiku: 200k.
 *  - Gemini: ai.google.dev/gemini-api/docs — all 2.5 / 3.x models: 1M.
 *  - GPT: chatai.guide — GPT-5.x: 400k; GPT-5.5+: 1M; nano/mini variants: 128k.
 *  - Grok 4: docs.x.ai — 256k.
 *  - Kimi K2.x: platform.kimi.ai — 262,144 tokens (256k).
 */
export function inferContextWindow(id: string): number {
  const lower = id.toLowerCase();

  // Any model with an explicit -1m suffix (e.g. claude-4-sonnet-1m)
  if (lower.includes("-1m")) return 1_048_576;

  // ── Claude ────────────────────────────────────────────────────────────────
  // Sonnet 4.6 / Opus 4.6 natively support 1M but Cursor enforces 200k server-side.
  // Registering at 200k avoids spurious 5× scaling in computeUsage.
  // All other Claude (4.5, 4, Haiku, …) are also 200k.
  if (lower.startsWith("claude-")) return 200_000;

  // ── Gemini ────────────────────────────────────────────────────────────────
  // Gemini 2.5 / 3.x family: 1M context.
  if (lower.startsWith("gemini-")) return 1_048_576;

  // ── GPT ───────────────────────────────────────────────────────────────────
  // nano / mini variants: 128k. GPT 5.6 Cursor cards advertise 272k in
  // default mode; 1M is a separate maximum, not assumed for this transport.
  if (/^gpt-[0-9.]*-(nano|mini)/.test(lower)) return 128_000;
  if (/^gpt-5\.6-(sol|terra|luna)(-|$)/.test(lower)) return 272_000;
  if (lower.startsWith("gpt-5.5")) return 1_048_576;
  if (lower.startsWith("gpt-")) return 400_000;

  // ── Grok ──────────────────────────────────────────────────────────────────
  // Grok 4 series: 256k.
  if (lower.startsWith("grok-") || lower.startsWith("cursor-grok-")) return 256_000;

  // ── Kimi ──────────────────────────────────────────────────────────────────
  // Kimi K2.x: 262,144 tokens (256k).
  if (lower.startsWith("kimi-")) return 262_144;

  // Composer, default, unknown: 200k.
  return 200_000;
}

export function normalizeCursorModels(models: readonly unknown[]): CursorModel[] {
  const byId = new Map<string, CursorModel>();
  for (const model of models) {
    if (!model || typeof model !== "object") continue;
    const m = model as Record<string, unknown>;
    const rawId = m["modelId"];
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) continue;
    const name = String(m["displayName"] || m["displayNameShort"] || m["displayModelId"] || id);
    byId.set(id, {
      id,
      name,
      reasoning: Boolean(m["thinkingDetails"]),
      contextWindow: inferContextWindow(id),
      maxTokens: 64_000,
    });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// ── Cost estimation ──

export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const MODEL_COST_TABLE: Record<string, ModelCost> = {
  // Cursor public model cards, checked 2026-09-05. Base-tier estimates only;
  // usage scaling, long-context premiums, and account surcharges are separate.
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-5-fast": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-5.6-sol": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  "gpt-5.6-sol-fast": { input: 8, output: 40, cacheRead: 0.8, cacheWrite: 10 },
  "gpt-5.6-terra": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-5.6-terra-fast": { input: 4, output: 24, cacheRead: 0.4, cacheWrite: 5 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  "gpt-5.6-luna-fast": { input: 0.4, output: 2.4, cacheRead: 0.04, cacheWrite: 0.5 },
  "cursor-grok-4.6": { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
  "cursor-grok-4.6-fast": { input: 4, output: 12, cacheRead: 1, cacheWrite: 0 },
  "composer-2.5": { input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
  "composer-2.5-fast": { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 0 },
  "gemini-3.8-flash": { input: 0.75, output: 3.5, cacheRead: 0.075, cacheWrite: 0 },
  "claude-4-sonnet": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-4.5-haiku": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-4.5-opus": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-4.5-sonnet": {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
  },
  "claude-4.6-opus": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-4.6-sonnet": {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
  },
  "claude-4.7-opus": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-4.8-opus": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "composer-1": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "composer-1.5": { input: 3.5, output: 17.5, cacheRead: 0.35, cacheWrite: 0 },
  "composer-2": { input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-2.5-flash": {
    input: 0.3,
    output: 2.5,
    cacheRead: 0.03,
    cacheWrite: 0,
  },
  "gemini-3-flash": { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
  "gemini-3-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-3.1-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-3.5-flash": { input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 0 },
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-fast": { input: 2.5, output: 20, cacheRead: 0.25, cacheWrite: 0 },
  "gpt-5-codex": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1-codex": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1-codex-max": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1-codex-mini": { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5-mini": { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5.2": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.2-codex": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.3-codex": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.4": { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 },
  "gpt-5.5": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
  "cursor-grok-4.5": { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
  "cursor-grok-4.5-fast": { input: 4, output: 18, cacheRead: 1, cacheWrite: 0 },
  "grok-4.20": { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 0 },
  "grok-4-3": { input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
  "grok-4.3": { input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
  "grok-build-0.1": { input: 1, output: 2, cacheRead: 0.2, cacheWrite: 0 },
  "kimi-k2.5": { input: 0.6, output: 3, cacheRead: 0.1, cacheWrite: 0 },
};

const MODEL_COST_PATTERNS: Array<{
  match: (id: string) => boolean;
  cost: ModelCost;
}> = [
  {
    match: (id) => /claude.*opus.*fast/i.test(id),
    cost: { input: 30, output: 150, cacheRead: 3, cacheWrite: 37.5 },
  },
  {
    match: (id) => /claude.*opus/i.test(id),
    cost: MODEL_COST_TABLE["claude-4.6-opus"]!,
  },
  {
    match: (id) => /claude.*haiku/i.test(id),
    cost: MODEL_COST_TABLE["claude-4.5-haiku"]!,
  },
  {
    match: (id) => /claude.*sonnet/i.test(id),
    cost: MODEL_COST_TABLE["claude-4.6-sonnet"]!,
  },
  {
    match: (id) => /composer/i.test(id),
    cost: MODEL_COST_TABLE["composer-1"]!,
  },
  {
    match: (id) => /gpt-5\.5/i.test(id),
    cost: MODEL_COST_TABLE["gpt-5.5"]!,
  },
  {
    match: (id) => /gpt-5\.4.*mini/i.test(id),
    cost: MODEL_COST_TABLE["gpt-5.4-mini"]!,
  },
  {
    match: (id) => /gpt-5\.4.*nano/i.test(id),
    cost: MODEL_COST_TABLE["gpt-5.4-nano"]!,
  },
  { match: (id) => /gpt-5\.4/i.test(id), cost: MODEL_COST_TABLE["gpt-5.4"]! },
  {
    match: (id) => /gpt-5\.3/i.test(id),
    cost: MODEL_COST_TABLE["gpt-5.3-codex"]!,
  },
  { match: (id) => /gpt-5\.2/i.test(id), cost: MODEL_COST_TABLE["gpt-5.2"]! },
  {
    match: (id) => /gpt-5.*mini/i.test(id),
    cost: MODEL_COST_TABLE["gpt-5-mini"]!,
  },
  { match: (id) => /gpt-5/i.test(id), cost: MODEL_COST_TABLE["gpt-5"]! },
  {
    match: (id) => /gemini.*3\.1/i.test(id),
    cost: MODEL_COST_TABLE["gemini-3.1-pro"]!,
  },
  {
    match: (id) => /gemini.*flash/i.test(id),
    cost: MODEL_COST_TABLE["gemini-2.5-flash"]!,
  },
  {
    match: (id) => /gemini/i.test(id),
    cost: MODEL_COST_TABLE["gemini-3-pro"]!,
  },
  { match: (id) => /grok/i.test(id), cost: MODEL_COST_TABLE["grok-4.20"]! },
  { match: (id) => /kimi/i.test(id), cost: MODEL_COST_TABLE["kimi-k2.5"]! },
];

const DEFAULT_COST: ModelCost = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 0,
};

export function estimateModelCost(modelId: string): ModelCost {
  const normalized = modelId.toLowerCase();
  const parsed = parseModelId(normalized);
  // Thinking and effort do not change the public base-tier rate; Fast can.
  const priceId = `${parsed.base}${parsed.fast ? "-fast" : ""}`;
  const exact = MODEL_COST_TABLE[normalized] ?? MODEL_COST_TABLE[priceId];
  if (exact) return exact;
  const stripped = normalized.replace(
    /-(high|medium|low|preview|thinking|spark-preview|fast)$/g,
    "",
  );
  const strippedMatch = MODEL_COST_TABLE[stripped];
  if (strippedMatch) return strippedMatch;
  return (
    MODEL_COST_PATTERNS.find((p) => p.match(normalized))?.cost ?? DEFAULT_COST
  );
}

// ── Effort-level dedup ──

export interface ProcessedModel extends CursorModel {
  supportsEffort: boolean;
  effortMap?: EffortMap;
}

export function supportsReasoningModelId(id: string): boolean {
  const { base, effort, thinking } = parseModelId(id);
  if (effort || thinking) return true;
  // Cursor Auto picks the backend model itself; it has no reasoning-effort suffix.
  if (base === "default") return false;
  return /^(claude|composer|cursor-grok|gemini|gpt|grok|kimi)(-|$)/i.test(base);
}

/** Map pi thinking levels to advertised Cursor suffixes, hiding unsupported off/max. */
export function buildThinkingLevelMap(effortMap: EffortMap): EffortMap {
  const fallback = effortMap.medium ?? effortMap.low ?? effortMap.high ?? null;
  return {
    off: effortMap.off ?? null,
    minimal: effortMap.minimal ?? fallback,
    low: effortMap.low ?? fallback,
    medium: effortMap.medium ?? fallback,
    high: effortMap.high ?? fallback,
    xhigh: effortMap.xhigh ?? null,
    max: effortMap.max ?? null,
  };
}

/** Dedup raw models: collapse effort variants into one entry with supportsReasoningEffort. */
export function processModels(raw: CursorModel[]): ProcessedModel[] {
  // Group by (base, fast, thinking)
  const groups = new Map<
    string,
    {
      base: string;
      fast: boolean;
      thinking: boolean;
      efforts: Map<string, CursorModel>;
    }
  >();

  for (const model of raw) {
    const p = parseModelId(model.id);
    const key = `${p.base}|${p.fast}|${p.thinking}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        base: p.base,
        fast: p.fast,
        thinking: p.thinking,
        efforts: new Map(),
      };
      groups.set(key, g);
    }
    g.efforts.set(p.effort, model);
  }

  const result: ProcessedModel[] = [];

  for (const g of groups.values()) {
    // Dedup when there are multiple effort variants, OR a single variant
    // whose effort is non-empty (e.g. claude-4.5-opus-high — strip the
    // mandatory effort suffix so the model appears as claude-4.5-opus
    // with effort mapping).
    const hasOnlyEffortVariants = g.efforts.size === 1 && !g.efforts.has("");
    if (g.efforts.size >= 2 || hasOnlyEffortVariants) {
      // Pick representative: prefer "medium" or default ("") for name/metadata
      const rep =
        g.efforts.get("medium") ??
        g.efforts.get("") ??
        [...g.efforts.values()][0]!;

      // Build deduped model ID: base + thinking/fast suffix (no effort)
      const id = canonicalModelId({ ...g, effort: "" });

      const effortMap = buildEffortMap(new Set(g.efforts.keys()));

      result.push({ ...rep, id, supportsEffort: true, effortMap });
    } else {
      // Keep single entries as-is (base model without effort variants)
      for (const model of g.efforts.values()) {
        result.push({ ...model, supportsEffort: false });
      }
    }
  }

  return result.sort((a, b) => a.id.localeCompare(b.id));
}

export function modelConfig(m: ProcessedModel) {
  const reasoning = m.supportsEffort || supportsReasoningModelId(m.id);
  const thinkingLevelMap =
    m.supportsEffort && m.effortMap
      ? buildThinkingLevelMap(m.effortMap)
      : undefined;

  return {
    id: m.id,
    name: m.name,
    reasoning,
    ...(thinkingLevelMap && { thinkingLevelMap }),
    input: ["text", "image"] as ("text" | "image")[],
    cost: estimateModelCost(m.id),
    contextWindow: inferContextWindow(m.id),
    maxTokens: m.maxTokens,
    compat: {
      supportsDeveloperRole: false,
      supportsReasoningEffort: m.supportsEffort,
      maxTokensField: "max_tokens" as const,
    },
  };
}

export const FALLBACK_MODELS: CursorModel[] = (
  rawFallbackModels as CursorModel[]
).map((model) => ({
  ...model,
  reasoning: supportsReasoningModelId(model.id),
}));
