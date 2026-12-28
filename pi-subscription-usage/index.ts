/**
 * pi-subscription-usage — floating subscription-usage panel (Pi extension).
 *
 * One non-capturing top-right overlay, mounted via `ctx.ui.custom()` at
 * `session_start` (TUI mode only), toggled with `handle.setHidden()` and ended
 * once through the factory's `done()` callback at `session_shutdown`. It shows Anthropic
 * (Claude) and OpenAI Codex usage — rolling windows where the plan has them, and the
 * monthly spend or credit limit of the corporate plans — OpenCode Go window usage and
 * the DeepSeek USD balance, polled every 5 minutes with read-only GETs. A provider Pi reports as unconfigured gets no card and no request. See
 * README.md and docs/providers.md.
 *
 * Invariants kept here (cited as I1–I12 below):
 * - I1 the token lives only as a local in `fetchUsage`; never in state/output/logs.
 * - I2 credentials only via `ctx.modelRegistry.getProviderAuth()` (per request);
 *   configured-ness via `getProviderAuthStatus()`; nothing read from disk or env.
 * - I3 one panel per session, never re-pushed; the `custom()` interaction is
 *   completed only through its `done()` callback — once, at session teardown (or
 *   from the factory when the session is already disposed); `OverlayHandle.hide()`
 *   is never called, the handle is used for `setHidden()` only.
 * - I4 per session: one unref'd interval, one AbortController, a `disposed`
 *   flag; the factory starts no timers and makes no requests.
 * - I5 everything (UI, scheduling, network) is gated on `ctx.mode === "tui"`.
 * - I6 nothing throws into Pi; failures become a `CardIssue`.
 * - I7 every plain panel line is <= width, at most PANEL_MAX_HEIGHT lines; characters are
 *   ASCII plus `╭╮╰╯─│━╸`.
 * - I8 known payload keys only; percent clamped 0..100; non-finite dropped.
 * - I9 auto-poll 5 min; every automatic fetch is serviced on
 *   the 30 s tick (a due fetch runs up to 30 s late); a non-429 failure of a
 *   scheduled fetch gets exactly one retry on the next 30 s tick (30-60 s after
 *   the failure), a failed retry waits for the next 5 min fetch;
 *   429 gets no quick retry; `Retry-After` ignored; no exponential backoff;
 *   manual refresh skips providers fetched < 30 s ago; `PI_OFFLINE=1` stops all
 *   automatic fetches, the quick retry included.
 * - I10 erasable-only TypeScript + type-only `@earendil-works/*` imports, so
 *   `node` can import this file without Pi present.
 * - I11 an unconfigured provider has no card and causes no request; configured-ness
 *   only via `getProviderAuthStatus` (no secret), at session start and first thing
 *   in every fetch attempt.
 * - I12 no code outside `ProviderId` and `PROVIDERS` names a provider id or title.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";

// ---------------------------------------------------------------------------
// 1. Constants (named, tunable)
// ---------------------------------------------------------------------------

export const POLL_MS = 300_000;
export const TICK_MS = 30_000;
export const FETCH_TIMEOUT_MS = 10_000;
export const RETRY_MS = 30_000;
export const MANUAL_MIN_GAP_MS = 30_000;
export const PANEL_WIDTH = 30;
export const PANEL_MAX_HEIGHT = 16;
export const MIN_TERM_COLS = 100;
export const MIN_TERM_ROWS = 22;
export const ANCHOR = "top-right" as const;
export const MARGIN = { top: 1, right: 1 };
export const COMMAND = "usage-panel";
export const SHORTCUT = "ctrl+alt+u";

const ANTHROPIC_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_URL = "https://chatgpt.com/backend-api/wham/usage";
const OPENCODE_GO_URL = "https://opencode.ai/zen/go/v1/usage";
const DEEPSEEK_URL = "https://api.deepseek.com/user/balance";
const ALLOWED_URLS: ReadonlySet<string> = new Set([ANTHROPIC_URL, CODEX_URL, OPENCODE_GO_URL, DEEPSEEK_URL]);

// ---------------------------------------------------------------------------
// 2. Types + pure logic (no I/O, no clock reads; `nowMs` is injected)
// ---------------------------------------------------------------------------

export type ProviderId = "anthropic" | "openai-codex" | "opencode-go" | "deepseek";
export type CardTitle = "Claude" | "OpenAI" | "OpenCode Go" | "DeepSeek";
export type CardIssue =
  | "not-logged-in"
  | "login-rejected"
  | "rate-limited"
  | "unavailable"
  | "bad-payload";
export interface UsageWindow {
  label: string;
  usedPercent: number;
  resetsAtMs?: number;
  /** The provider reports this window as exhausted (OpenCode Go `status: "rate-limited"`). */
  limited?: boolean;
}
/** A monthly spend or credit limit. */
export interface UsageSpend {
  /** `used / limit`, clamped 0..100; absent when `limit` is missing or not > 0. */
  usedPercent?: number;
  used: number;
  limit?: number;
  unit: "USD" | "credits";
  resetsAtMs?: number;
}
export interface UsageBalance {
  currency: "USD";
  /** Finite, >= 0; absent when the reply has no USD entry. */
  amount?: number;
  available: boolean;
}
export interface UsageSnapshot {
  windows: UsageWindow[];
  spend?: UsageSpend;
  balance?: UsageBalance;
  fetchedAtMs: number;
}
export interface CardView {
  title: CardTitle;
  last?: UsageSnapshot;
  issue?: CardIssue;
  stale: boolean;
}
export type Paint = (
  kind: "accent" | "dim" | "muted" | "success" | "warning" | "error",
  text: string,
) => string;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const clampPercent = (n: number): number => Math.min(100, Math.max(0, n));

/** Display-only money: a finite number or a strict decimal string (no exponent, no padding), else undefined. */
function parseAmount(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined; // a long decimal string overflows to ±Infinity (I8)
}

/** A spend reading; `usedPercent` only when `limit` is finite and > 0, so a missing limit never divides by zero. */
function makeSpend(
  used: number,
  limit: number | undefined,
  unit: UsageSpend["unit"],
  resetsAtMs: number | undefined,
): UsageSpend {
  const hasLimit = limit !== undefined && Number.isFinite(limit) && limit > 0;
  return {
    used,
    unit,
    ...(hasLimit ? { limit, usedPercent: clampPercent((used / limit) * 100) } : {}),
    ...(resetsAtMs !== undefined && Number.isFinite(resetsAtMs) ? { resetsAtMs } : {}),
  };
}

/** `{amount_minor, exponent, currency: "USD"}` → dollars; any other currency or shape → undefined. */
function minorUsd(v: unknown): number | undefined {
  if (!isObject(v) || v.currency !== "USD") return undefined;
  const minor = v.amount_minor;
  const exp = v.exponent;
  if (typeof minor !== "number" || !Number.isFinite(minor)) return undefined;
  if (typeof exp !== "number" || !Number.isInteger(exp) || exp < 0 || exp > 6) return undefined;
  return minor / 10 ** exp;
}

/**
 * Anthropic `/api/oauth/usage`: only `five_hour` / `seven_day` and `spend.{used,limit}` are read (I8).
 * The reply carries no spend reset time; the dashboard resets the spend limit at the first instant
 * of the next UTC month, so that is the reset kept.
 */
export function parseAnthropicUsage(json: unknown, nowMs: number): UsageSnapshot | undefined {
  if (!isObject(json)) return undefined;
  const windows: UsageWindow[] = [];
  for (const [key, label] of [
    ["five_hour", "5h"],
    ["seven_day", "7d"],
  ] as const) {
    const bucket = json[key];
    if (!isObject(bucket)) continue;
    const used = bucket.utilization;
    if (typeof used !== "number" || !Number.isFinite(used)) continue;
    const resets = typeof bucket.resets_at === "string" ? Date.parse(bucket.resets_at) : NaN;
    windows.push({
      label,
      usedPercent: clampPercent(used),
      ...(Number.isFinite(resets) ? { resetsAtMs: resets } : {}),
    });
  }
  let spend: UsageSpend | undefined;
  if (isObject(json.spend)) {
    const used = minorUsd(json.spend.used);
    if (used !== undefined) {
      const now = new Date(nowMs);
      const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
      spend = makeSpend(used, minorUsd(json.spend.limit), "USD", nextMonth);
    }
  }
  if (!windows.length && !spend) return undefined;
  return { windows, ...(spend ? { spend } : {}), fetchedAtMs: nowMs };
}

/**
 * Codex plans with a weekly window only (no 5h limit): `prolite` is ChatGPT Pro $100.
 * Any other plan (e.g. `plus`, $20) shows every window the reply carries.
 */
export const CODEX_WEEKLY_ONLY_PLANS: readonly string[] = ["prolite"];
const WEEK_SECONDS = 604_800;

/**
 * Codex `/backend-api/wham/usage`: only `plan_type`, `rate_limit.{primary,secondary}_window` and
 * `spend_control.individual_limit.{limit,used,reset_at}` are read (I8). On a weekly-only plan,
 * windows with a known duration under 7d are dropped (unless that would leave none).
 */
export function parseCodexUsage(json: unknown, nowMs: number): UsageSnapshot | undefined {
  if (!isObject(json)) return undefined;
  const weeklyOnly = typeof json.plan_type === "string" && CODEX_WEEKLY_ONLY_PLANS.includes(json.plan_type);
  const windows: UsageWindow[] = [];
  const shortWindows: UsageWindow[] = [];
  const rateLimit = isObject(json.rate_limit) ? json.rate_limit : {};
  for (const [key, fallback] of [
    ["primary_window", "primary"],
    ["secondary_window", "secondary"],
  ] as const) {
    const win = rateLimit[key];
    if (!isObject(win)) continue;
    const used = win.used_percent;
    if (typeof used !== "number" || !Number.isFinite(used)) continue;
    const seconds = typeof win.limit_window_seconds === "number" ? win.limit_window_seconds : undefined;
    const resetAt = typeof win.reset_at === "number" && Number.isFinite(win.reset_at) ? win.reset_at : undefined;
    const entry: UsageWindow = {
      label: windowLabel(seconds, fallback),
      usedPercent: clampPercent(used),
      ...(resetAt !== undefined ? { resetsAtMs: resetAt * 1000 } : {}),
    };
    const short = weeklyOnly && seconds !== undefined && Number.isFinite(seconds) && seconds < WEEK_SECONDS;
    (short ? shortWindows : windows).push(entry);
  }
  if (!windows.length) windows.push(...shortWindows);
  let spend: UsageSpend | undefined;
  const limitInfo = isObject(json.spend_control) ? json.spend_control.individual_limit : undefined;
  if (isObject(limitInfo)) {
    const used = parseAmount(limitInfo.used);
    const resetAt = limitInfo.reset_at;
    if (used !== undefined) {
      const resetsAtMs = typeof resetAt === "number" && Number.isFinite(resetAt) ? resetAt * 1000 : undefined;
      spend = makeSpend(used, parseAmount(limitInfo.limit), "credits", resetsAtMs);
    }
  }
  if (!windows.length && !spend) return undefined;
  return { windows, ...(spend ? { spend } : {}), fetchedAtMs: nowMs };
}

/** OpenCode Go `GET /zen/go/v1/usage` (undocumented): only `usage.{rolling,weekly,monthly}.{percent,resetsAt,status}` are read (I8). */
export function parseOpenCodeGoUsage(json: unknown, nowMs: number): UsageSnapshot | undefined {
  if (!isObject(json) || !isObject(json.usage)) return undefined;
  const windows: UsageWindow[] = [];
  for (const [key, label] of [
    ["rolling", "5h"],
    ["weekly", "7d"],
    ["monthly", "mo"],
  ] as const) {
    const win = json.usage[key];
    if (!isObject(win)) continue;
    const used = win.percent;
    if (typeof used !== "number" || !Number.isFinite(used)) continue;
    const resets = typeof win.resetsAt === "string" ? Date.parse(win.resetsAt) : NaN;
    windows.push({
      label,
      usedPercent: clampPercent(used),
      ...(Number.isFinite(resets) ? { resetsAtMs: resets } : {}),
      ...(win.status === "rate-limited" ? { limited: true } : {}),
    });
  }
  return windows.length ? { windows, fetchedAtMs: nowMs } : undefined;
}

/** DeepSeek `GET /user/balance`: only `is_available` and the `USD` entry's `total_balance` are read (I8). */
export function parseDeepSeekBalance(json: unknown, nowMs: number): UsageSnapshot | undefined {
  if (!isObject(json) || typeof json.is_available !== "boolean" || !Array.isArray(json.balance_infos)) {
    return undefined;
  }
  const available = json.is_available;
  const usd = json.balance_infos.find((e: unknown) => isObject(e) && e.currency === "USD");
  if (!isObject(usd)) return { windows: [], balance: { currency: "USD", available }, fetchedAtMs: nowMs };
  const amount = parseAmount(usd.total_balance);
  if (amount === undefined) return undefined;
  return { windows: [], balance: { currency: "USD", amount: Math.max(0, amount), available }, fetchedAtMs: nowMs };
}

/** `18000 -> "5h"`, `604800 -> "7d"`; the largest whole unit, or `fallback` when unknown. */
export function windowLabel(seconds: number | undefined, fallback: string): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return fallback;
  if (seconds >= 86_400) return Math.floor(seconds / 86_400) + "d";
  if (seconds >= 3_600) return Math.floor(seconds / 3_600) + "h";
  if (seconds >= 60) return Math.floor(seconds / 60) + "m";
  return Math.floor(seconds) + "s";
}

/** `""` unknown, `"now"` (<= 0), `"37m"`, `"2h14m"`, `"4d03h"`. */
export function formatCountdown(resetsAtMs: number | undefined, nowMs: number): string {
  if (resetsAtMs === undefined || !Number.isFinite(resetsAtMs)) return "";
  const diff = resetsAtMs - nowMs;
  if (diff <= 0) return "now";
  const minutes = Math.max(1, Math.floor(diff / 60_000));
  const pad = (n: number): string => String(n).padStart(2, "0");
  if (minutes < 60) return minutes + "m";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + "h" + pad(minutes % 60) + "m";
  return Math.floor(hours / 24) + "d" + pad(hours % 24) + "h";
}

export function classifyHttpFailure(status: number): CardIssue {
  if (status === 401 || status === 403) return "login-rejected";
  if (status === 429) return "rate-limited";
  return "unavailable";
}

/**
 * Schedule after one fetch attempt (I9). Success, 429 and config issues
 * (no request was made) wait for the regular 5 min fetch. Any other failure gets one
 * quick retry after RETRY_MS; `quickRetryUsed` says the failed attempt was already
 * that retry (or a manual refresh), so it waits for the regular fetch. `Retry-After`
 * is never read.
 */
export function nextSchedule(
  quickRetryUsed: boolean,
  outcome: { ok: true } | { ok: false; issue: CardIssue },
  nowMs: number,
): { retryPending: boolean; nextFetchAtMs: number } {
  const regular = { retryPending: false, nextFetchAtMs: nowMs + POLL_MS };
  if (outcome.ok || quickRetryUsed) return regular;
  if (outcome.issue === "rate-limited" || outcome.issue === "not-logged-in") return regular;
  return { retryPending: true, nextFetchAtMs: nowMs + RETRY_MS };
}

/** `chatgpt_account_id` from the codex JWT, as Pi itself reads it. Never throws. */
export function codexAccountId(token: string): string | undefined {
  try {
    const parts = token.split(".");
    const claims = parts[1];
    if (parts.length !== 3 || claims === undefined) return undefined;
    const b64 = claims.replace(/-/g, "+").replace(/_/g, "/");
    const payload: unknown = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
    if (!isObject(payload)) return undefined;
    const auth = payload["https://api.openai.com/auth"];
    if (!isObject(auth)) return undefined;
    const id = auth.chatgpt_account_id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Fixed reason text per issue (I1: no response or credential data reaches the panel). */
function issueLines(issue: CardIssue): string[] {
  switch (issue) {
    case "not-logged-in":
      return ["not logged in"];
    case "login-rejected":
      return ["login rejected"];
    case "rate-limited":
      return ["rate limited"];
    case "unavailable":
      return ["unavailable"];
    case "bad-payload":
      return ["unexpected reply"];
  }
}

const LIMITED = "limited";

/**
 * Boxed panel lines. Each card is a title row and one row per window, monthly spend or
 * balance, with no blank rows between cards. A window row is its `5h` / `7d` / `mo` label, a
 * half-cell line bar (left out below 3 cells) and percent; a `limited` window shows `limited`
 * in place of the bar. The spend row has no label and a 3-cell wider bar. A balance row is
 * `bal` and the USD amount. Every line's plain text is <= `width` columns before `paint` adds
 * ANSI; characters are ASCII plus `╭╮╰╯─│━╸`; at most PANEL_MAX_HEIGHT lines.
 */
export function renderPanelLines(
  cards: CardView[],
  width: number,
  nowMs: number,
  paint: Paint,
): string[] {
  const w = Math.max(4, Math.floor(width));
  const inner = w - 2;
  type Kind = Parameters<Paint>[0];
  const row = (segments: Array<[string, Kind?]>): string => {
    let left = inner;
    let out = "";
    for (const [text, kind] of segments) {
      const piece = text.slice(0, Math.max(0, left));
      if (!piece) break;
      left -= piece.length;
      out += kind ? paint(kind, piece) : piece;
    }
    return "│" + out + " ".repeat(left) + "│";
  };
  // The label is undefined for the monthly spend row, which gives its 3 columns to the bar.
  const percentRow = (label: string | undefined, usedPercent: number, limited = false): string => {
    const shown = Math.round(clampPercent(usedPercent));
    const kind: Kind = limited || usedPercent >= 80 ? "error" : usedPercent < 50 ? "success" : "warning";
    const segments: Array<[string, Kind?]> = [[" "]];
    const shownLabel = label === undefined ? undefined : label.padEnd(2);
    if (shownLabel !== undefined) segments.push([shownLabel, kind], [" "]);
    // 1 leading space + label + 1 space before the bar + 1 after it + 4 percent + 1 right margin.
    const barWidth = inner - (shownLabel === undefined ? 7 : 8 + shownLabel.length);
    if (limited && barWidth >= LIMITED.length) {
      segments.push([LIMITED.padEnd(barWidth), "error"], [" "]);
    } else if (barWidth >= 3) {
      // Filled from the shown percent, so the bar never disagrees with the number beside it;
      // a non-zero percent gets at least a half cell so it never looks empty.
      const halves = Math.max(shown > 0 ? 1 : 0, Math.round((shown / 100) * barWidth * 2));
      const fill = "━".repeat(Math.floor(halves / 2)) + (halves % 2 ? "╸" : "");
      const track = "─".repeat(barWidth - fill.length);
      // `row` stops at the first empty segment, so an empty fill (0%) or track (100%) is left out.
      if (fill) segments.push([fill, kind]);
      if (track) segments.push([track, "dim"]);
      segments.push([" "]);
    }
    segments.push([(shown + "%").padStart(4), kind]);
    return row(segments);
  };
  const body: string[] = [];
  for (const card of cards) {
    let title = " " + card.title;
    if (card.stale) {
      title += " stale";
      if (card.last) {
        const age = nowMs - card.last.fetchedAtMs;
        title += age >= 60_000 ? " " + formatCountdown(nowMs + age, nowMs) : " <1m";
      }
    }
    body.push(row([[title, card.stale ? "warning" : "accent"]]));
    const windows = card.last?.windows ?? [];
    for (const win of windows) body.push(percentRow(win.label, win.usedPercent, win.limited === true));
    const spend = card.last?.spend;
    if (spend) {
      if (spend.usedPercent === undefined) body.push(row([[" no limit", "dim"]]));
      else body.push(percentRow(undefined, spend.usedPercent));
    }
    const bal = card.last?.balance;
    if (bal) {
      const segments: Array<[string, Kind?]> =
        bal.amount === undefined
          ? [[bal.available ? " no USD balance" : " no balance", bal.available ? "dim" : "error"]]
          : [[" " + "bal".padEnd(4) + ("$" + bal.amount.toFixed(2)).padStart(8), bal.available ? "success" : "error"]];
      if (bal.amount !== undefined && !bal.available) segments.push([" no balance", "error"]);
      body.push(row(segments));
    }
    if (!windows.length && !spend && !bal) {
      const lines = card.issue ? issueLines(card.issue) : ["no data yet"];
      for (const line of lines) body.push(row([[" " + line, "dim"]]));
    }
  }
  return [
    "╭" + "─".repeat(inner) + "╮",
    ...body.slice(0, Math.max(0, PANEL_MAX_HEIGHT - 2)),
    "╰" + "─".repeat(inner) + "╯",
  ];
}

// ---------------------------------------------------------------------------
// 3. Effectful layer (network and overlay checked by hand; session tests stub fetch)
// ---------------------------------------------------------------------------

type FetchOutcome =
  | { ok: true; snapshot: UsageSnapshot }
  | { ok: false; issue: CardIssue };

interface ProviderState {
  last?: UsageSnapshot;
  issue?: CardIssue;
  /** Pi reports a login/key for this provider (I11); unconfigured → no card, no request. */
  configured: boolean;
  nextFetchAtMs: number;
  /** The next automatic attempt is the single quick retry (I9). */
  retryPending: boolean;
  inFlight: boolean;
  lastFetchAtMs?: number;
}

interface PanelSession {
  readonly ctx: ExtensionContext;
  readonly abort: AbortController;
  readonly providers: Record<ProviderId, ProviderState>;
  disposed: boolean;
  hiddenWanted: boolean;
  /** Pi's `custom()` completion callback; cleared when used (I3). */
  done?: () => void;
  handle?: OverlayHandle;
  tui?: TUI;
  interval?: ReturnType<typeof setInterval>;
}

/** One descriptor per provider; the list order is the card order (I12). */
interface ProviderSpec {
  readonly id: ProviderId;
  readonly title: CardTitle;
  readonly url: string;
  /** Pure; returns a fresh object and never retains the token (I1). */
  readonly extraHeaders?: (token: string) => Record<string, string>;
  readonly parse: (json: unknown, nowMs: number) => UsageSnapshot | undefined;
}

const codexHeaders = (token: string): Record<string, string> => {
  const accountId = codexAccountId(token);
  return accountId ? { "ChatGPT-Account-Id": accountId } : {};
};

export const PROVIDERS: readonly ProviderSpec[] = [
  {
    id: "anthropic",
    title: "Claude",
    url: ANTHROPIC_URL,
    extraHeaders: () => ({ "anthropic-beta": "oauth-2025-04-20" }),
    parse: parseAnthropicUsage,
  },
  { id: "openai-codex", title: "OpenAI", url: CODEX_URL, extraHeaders: codexHeaders, parse: parseCodexUsage },
  { id: "opencode-go", title: "OpenCode Go", url: OPENCODE_GO_URL, parse: parseOpenCodeGoUsage },
  { id: "deepseek", title: "DeepSeek", url: DEEPSEEK_URL, parse: parseDeepSeekBalance },
];

const fail = (issue: CardIssue): FetchOutcome => ({ ok: false, issue });

/** Synchronous, no secret read, never throws (I11). */
function isConfigured(ctx: ExtensionContext, id: ProviderId): boolean {
  try {
    return ctx.modelRegistry.getProviderAuthStatus(id).configured === true;
  } catch {
    return false;
  }
}

/** The session signal plus a FETCH_TIMEOUT_MS deadline; `clear` stops the deadline timer. */
function withDeadline(signal: AbortSignal): { signal: AbortSignal; clear: () => void } {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), FETCH_TIMEOUT_MS);
  return { signal: AbortSignal.any([signal, deadline.signal]), clear: () => clearTimeout(timer) };
}

/**
 * One read-only GET. The token is a local here and nowhere else (I1); it is
 * re-resolved on every request via `getProviderAuth` (I2). That is Pi's own lookup (it may
 * refresh a login) and is awaited as is, with no deadline of the panel's: the provider stays in
 * flight until it settles, so a slow lookup is never started twice. The request then gets its
 * own FETCH_TIMEOUT_MS deadline. Once the session has ended no request starts. Never throws (I6).
 */
async function fetchUsage(spec: ProviderSpec, ctx: ExtensionContext, signal: AbortSignal): Promise<FetchOutcome> {
  let request: { signal: AbortSignal; clear: () => void } | undefined;
  try {
    let token: string | undefined;
    try {
      token = (await ctx.modelRegistry.getProviderAuth(spec.id))?.auth.apiKey;
    } catch {
      token = undefined;
    }
    if (signal.aborted) return fail("unavailable");
    if (!token) return fail("not-logged-in");

    const headers: Record<string, string> = {
      Authorization: "Bearer " + token,
      Accept: "application/json",
      ...spec.extraHeaders?.(token),
    };

    // The token is a secret, so it is only ever sent to one of the known provider endpoints.
    if (!ALLOWED_URLS.has(spec.url)) return fail("unavailable");

    request = withDeadline(signal);
    let res: Response;
    try {
      res = await fetch(spec.url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: request.signal,
      });
    } catch {
      return fail("unavailable");
    }
    if (!res.ok) {
      try {
        void res.body?.cancel().catch(() => {});
      } catch {
        /* ignore */
      }
      return fail(classifyHttpFailure(res.status));
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return fail("bad-payload");
    }
    const now = Date.now();
    const snapshot = spec.parse(json, now);
    return snapshot ? { ok: true, snapshot } : fail("bad-payload");
  } catch {
    return fail("unavailable");
  } finally {
    request?.clear();
  }
}

const freshProvider = (configured: boolean): ProviderState => ({
  configured,
  nextFetchAtMs: 0,
  retryPending: false,
  inFlight: false,
});

/** Per-session closure state. The interval re-renders countdowns and runs due fetches. */
function createPanelSession(ctx: ExtensionContext): PanelSession {
  const session: PanelSession = {
    ctx,
    abort: new AbortController(),
    providers: Object.fromEntries(PROVIDERS.map((p) => [p.id, freshProvider(isConfigured(ctx, p.id))])) as Record<
      ProviderId,
      ProviderState
    >,
    disposed: false,
    hiddenWanted: false,
  };
  const interval = setInterval(() => {
    if (session.disposed) return;
    runDueFetches(session);
    requestRender(session);
  }, TICK_MS);
  interval.unref?.();
  session.interval = interval;
  return session;
}

function requestRender(session: PanelSession): void {
  try {
    session.tui?.requestRender();
  } catch {
    /* a failed render request must never reach Pi */
  }
}

/**
 * I11: configured-ness, before any request gate. Synchronous, no secret, no network.
 * Unconfigured → replace the state (drops last/issue/inFlight, so a logout hides the card at once),
 * keeping only the request timestamp so the 30 s manual-refresh gap still applies to the next real request.
 */
function reconcileConfigured(session: PanelSession, spec: ProviderSpec): boolean {
  const st = session.providers[spec.id];
  if (isConfigured(session.ctx, spec.id)) {
    st.configured = true;
    return true;
  }
  const reset = freshProvider(false); // replace, not merge
  if (st.lastFetchAtMs !== undefined) reset.lastFetchAtMs = st.lastFetchAtMs;
  session.providers[spec.id] = reset;
  requestRender(session);
  return false;
}

/** One provider fetch; applies the outcome to session state. Never throws. A manual fetch never earns the quick retry. */
async function fetchProvider(session: PanelSession, spec: ProviderSpec, manual = false): Promise<void> {
  const st = session.providers[spec.id];
  if (session.disposed || st.inFlight) return;
  if (!reconcileConfigured(session, spec)) return; // I11: configured-ness first
  st.inFlight = true;
  st.lastFetchAtMs = Date.now();
  let outcome: FetchOutcome;
  try {
    outcome = await fetchUsage(spec, session.ctx, session.abort.signal);
  } catch {
    outcome = fail("unavailable");
  }
  st.inFlight = false;
  if (session.disposed) return;
  const now = Date.now();
  if (outcome.ok) {
    st.last = outcome.snapshot;
    st.issue = undefined;
  } else {
    st.issue = outcome.issue;
  }
  const next = nextSchedule(manual || st.retryPending, outcome, now);
  st.retryPending = next.retryPending;
  st.nextFetchAtMs = next.nextFetchAtMs;
  requestRender(session);
}

/** Automatic fetches: due, not in flight, and not `PI_OFFLINE=1` (I9). */
function runDueFetches(session: PanelSession): void {
  if (globalThis.process?.env?.PI_OFFLINE === "1") return;
  const now = Date.now();
  for (const spec of PROVIDERS) {
    const st = session.providers[spec.id];
    if (!st.inFlight && now >= st.nextFetchAtMs) void fetchProvider(session, spec);
  }
}

/** Manual refresh: skips providers fetched < MANUAL_MIN_GAP_MS ago and says which. Returns a notify text. */
async function refreshNow(session: PanelSession): Promise<string> {
  const now = Date.now();
  const notes: string[] = [];
  const jobs: Array<Promise<void>> = [];
  const started: ProviderSpec[] = [];
  for (const spec of PROVIDERS) {
    if (!reconcileConfigured(session, spec)) continue; // no card, no request, no note
    const st = session.providers[spec.id];
    const name = spec.title;
    if (st.inFlight) {
      notes.push(name + ": fetch in progress");
    } else if (st.lastFetchAtMs !== undefined && now - st.lastFetchAtMs < MANUAL_MIN_GAP_MS) {
      notes.push(name + ": fetched " + Math.round((now - st.lastFetchAtMs) / 1000) + "s ago, skipped");
    } else {
      started.push(spec);
      jobs.push(fetchProvider(session, spec, true));
    }
  }
  await Promise.all(jobs);
  for (const spec of started) {
    const st = session.providers[spec.id];
    if (st.configured) notes.push(spec.title + ": " + (st.issue ?? "refreshed"));
  }
  return notes.length ? "usage panel: " + notes.join("; ") : "usage panel: no providers configured";
}

function buildCards(session: PanelSession, nowMs: number): CardView[] {
  return PROVIDERS.filter((p) => session.providers[p.id].configured).map((p) => {
    const st = session.providers[p.id];
    const stale = !!st.last && (!!st.issue || nowMs - st.last.fetchedAtMs > 2 * POLL_MS);
    return { title: p.title, last: st.last, issue: st.issue, stale };
  });
}

/** Idempotent: safe to call twice, and before the overlay handle has arrived. */
function disposeSession(session: PanelSession): void {
  session.disposed = true;
  try {
    session.abort.abort();
  } catch {
    /* ignore */
  }
  if (session.interval) clearInterval(session.interval);
  session.interval = undefined;
  session.handle = undefined;
  completePanel(session);
}

/** Calls the stored `done()` at most once (I3); Pi's own `closed` flag makes repeats no-ops too. */
function completePanel(session: PanelSession): void {
  const done = session.done;
  session.done = undefined;
  try {
    done?.();
  } catch {
    /* ignore */
  }
}

/** The only function that would differ under Fallback F (setWidget). Calls `done()` only via `completePanel` (I3). */
function mountPanel(ctx: ExtensionContext, session: PanelSession): void {
  void ctx.ui
    .custom<void>(
      (tui, theme, _keybindings, done) => {
        session.done = () => done();
        if (session.disposed) completePanel(session);
        session.tui = tui;
        const paint: Paint = (kind, text) => theme.fg(kind, text);
        return {
          render: (width: number): string[] => {
            const now = Date.now();
            return renderPanelLines(buildCards(session, now), Math.min(width, PANEL_WIDTH), now, paint);
          },
          invalidate: (): void => {},
        };
      },
      {
        overlay: true,
        overlayOptions: {
          nonCapturing: true,
          anchor: ANCHOR,
          width: PANEL_WIDTH,
          maxHeight: PANEL_MAX_HEIGHT,
          margin: MARGIN,
          visible: (w: number, h: number) =>
            w >= MIN_TERM_COLS && h >= MIN_TERM_ROWS && PROVIDERS.some((p) => session.providers[p.id].configured),
        },
        onHandle: (handle) => {
          if (session.disposed) return;
          session.handle = handle;
          if (session.hiddenWanted) handle.setHidden(true);
        },
      },
    )
    .catch(() => {});
}

function setHidden(session: PanelSession, hidden: boolean): void {
  session.hiddenWanted = hidden;
  try {
    session.handle?.setHidden(hidden);
    session.tui?.requestRender();
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 4. Default-export factory — registers only; no timers, no requests.
// ---------------------------------------------------------------------------

export default function subscriptionUsage(pi: ExtensionAPI): void {
  let session: PanelSession | undefined;

  const stop = (): void => {
    if (session) disposeSession(session);
    session = undefined;
  };

  const notActive = (ctx: ExtensionContext): void => {
    if (ctx.hasUI) ctx.ui.notify("usage panel: not active in this session", "info");
  };

  const toggle = (ctx: ExtensionContext, mode: "toggle" | "show" | "hide"): void => {
    if (ctx.mode !== "tui" || !session) return notActive(ctx);
    const hidden = mode === "toggle" ? !session.hiddenWanted : mode === "hide";
    setHidden(session, hidden);
  };

  pi.on("session_start", (_event, ctx) => {
    try {
      if (ctx.mode !== "tui") return;
      stop();
      const created = createPanelSession(ctx);
      session = created;
      mountPanel(ctx, created);
      queueMicrotask(() => {
        try {
          if (!created.disposed) runDueFetches(created);
        } catch {
          /* never throw into Pi */
        }
      });
    } catch {
      stop();
    }
  });

  pi.on("session_shutdown", () => {
    try {
      stop();
    } catch {
      /* never throw into Pi */
    }
  });

  pi.registerCommand(COMMAND, {
    description: "Subscription usage panel: [toggle|show|hide|refresh]",
    getArgumentCompletions: (prefix: string) => {
      const items = ["toggle", "show", "hide", "refresh"]
        .filter((v) => v.startsWith(prefix.trim()))
        .map((v) => ({ value: v, label: v }));
      return items.length ? items : null;
    },
    handler: async (args: string, ctx) => {
      try {
        const arg = args.trim().toLowerCase() || "toggle";
        if (arg === "refresh") {
          if (ctx.mode !== "tui" || !session) return notActive(ctx);
          const text = await refreshNow(session);
          if (ctx.hasUI) ctx.ui.notify(text, "info");
        } else if (arg === "toggle" || arg === "show" || arg === "hide") {
          toggle(ctx, arg);
        } else if (ctx.hasUI) {
          ctx.ui.notify("usage: /" + COMMAND + " [toggle|show|hide|refresh]", "warning");
        }
      } catch {
        /* never throw into Pi */
      }
    },
  });

  pi.registerShortcut(SHORTCUT, {
    description: "Toggle the subscription usage panel",
    handler: (ctx) => {
      try {
        toggle(ctx, "toggle");
      } catch {
        /* never throw into Pi */
      }
    },
  });
}
