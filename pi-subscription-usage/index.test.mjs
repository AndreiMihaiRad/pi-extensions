#!/usr/bin/env node
/**
 * Parser, rendering, scheduling and session checks for index.ts.
 * No Pi, no network, no real credentials: fixtures are inline, redacted payload
 * shapes; token strings are fake. Run:
 *   npm test
 * (imports the .ts directly — relies on Node type stripping, Node >= 22.18.)
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as ext from "./index.ts";
import {
  MIN_TERM_ROWS,
  PANEL_MAX_HEIGHT,
  PANEL_WIDTH,
  PROVIDERS,
  classifyHttpFailure,
  codexAccountId,
  formatCountdown,
  parseAnthropicUsage,
  parseCodexUsage,
  parseDeepSeekBalance,
  parseOpenCodeGoUsage,
  renderPanelLines,
  windowLabel,
} from "./index.ts";

const NOW = Date.parse("2026-10-08T15:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FAKE_TOKEN = "sk-ant-oat-FAKE-TOKEN-0123456789";

const plain = (_kind, text) => text;
const cols = (s) => [...s].length;

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const fakeJwt = (payload) => `${b64url({ alg: "none" })}.${b64url(payload)}.sig`;

// Redacted shape of the live Anthropic reply.
const ANTHROPIC_FIXTURE = {
  five_hour: { utilization: 13.0, resets_at: "2026-10-08T17:19:59.000000+00:00" },
  seven_day: { utilization: 2.0, resets_at: "2026-10-14T09:00:00.000000+00:00" },
  seven_day_opus: null,
  seven_day_sonnet: null,
  iguana_necktie: { utilization: 0.0, limit_dollars: 250, used_dollars: 0.0 },
};

const codexFixture = (primarySeconds, secondarySeconds, planType = "plus") => ({
  plan_type: planType,
  rate_limit: {
    primary_window: { used_percent: 41.5, limit_window_seconds: primarySeconds, reset_at: 1_791_480_000 },
    secondary_window: { used_percent: 7, limit_window_seconds: secondarySeconds, reset_at: 1_791_900_000 },
  },
  additional_rate_limits: [],
  credits: { has_credits: false },
});

// Shape of the OpenCode Go usage reply (fetched 2026-10-08).
const OPENCODE_GO_FIXTURE = {
  usage: {
    rolling: { status: "ok", percent: 5, resetsAt: "2026-10-08T19:10:07.880Z" },
    weekly: { status: "ok", percent: 46, resetsAt: "2026-10-12T00:00:00.880Z" },
    monthly: { status: "ok", percent: 41, resetsAt: "2026-10-30T05:27:23.880Z" },
  },
};

// Documented DeepSeek `GET /user/balance` shape: amounts are strings.
const deepseekFixture = (infos, isAvailable = true) => ({ is_available: isAvailable, balance_infos: infos });
const usdInfo = (total) => ({ currency: "USD", total_balance: total, granted_balance: "0.00", topped_up_balance: total });
const cnyInfo = (total) => ({ currency: "CNY", total_balance: total, granted_balance: "0.00", topped_up_balance: total });

describe("T1 parseAnthropicUsage — live-shape fixture", () => {
  test("two windows 5h 13 / 7d 2, resets parsed, codename keys ignored", () => {
    const snap = parseAnthropicUsage(ANTHROPIC_FIXTURE, NOW);
    assert.equal(snap.fetchedAtMs, NOW);
    assert.deepEqual(
      snap.windows.map((w) => [w.label, w.usedPercent]),
      [
        ["5h", 13],
        ["7d", 2],
      ],
    );
    assert.equal(snap.windows[0].resetsAtMs, Date.parse("2026-10-08T17:19:59Z"));
    assert.equal(snap.windows[1].resetsAtMs, Date.parse("2026-10-14T09:00:00Z"));
  });
});

describe("T2 parseAnthropicUsage — missing buckets", () => {
  test("one bucket missing/null → one window", () => {
    const snap = parseAnthropicUsage({ five_hour: null, seven_day: { utilization: 5 } }, NOW);
    assert.deepEqual(snap.windows, [{ label: "7d", usedPercent: 5 }]);
  });
  test("both buckets missing, null or non-finite → undefined", () => {
    assert.equal(parseAnthropicUsage({}, NOW), undefined);
    assert.equal(parseAnthropicUsage({ five_hour: null, seven_day: null }, NOW), undefined);
    assert.equal(parseAnthropicUsage({ five_hour: { utilization: "x" } }, NOW), undefined);
    assert.equal(parseAnthropicUsage({ five_hour: { utilization: Infinity } }, NOW), undefined);
  });
  test("percent clamped to 0..100", () => {
    const snap = parseAnthropicUsage(
      { five_hour: { utilization: 140 }, seven_day: { utilization: -3 } },
      NOW,
    );
    assert.deepEqual(
      snap.windows.map((w) => w.usedPercent),
      [100, 0],
    );
  });
});

describe("T3 parseCodexUsage — 5h / 7d", () => {
  test("18000 s / 604800 s → 5h / 7d, reset_at seconds → ms", () => {
    const snap = parseCodexUsage(codexFixture(18_000, 604_800), NOW);
    assert.deepEqual(
      snap.windows.map((w) => [w.label, w.usedPercent, w.resetsAtMs]),
      [
        ["5h", 41.5, 1_791_480_000_000],
        ["7d", 7, 1_791_900_000_000],
      ],
    );
  });
});

describe("T3b parseCodexUsage — plan-dependent windows", () => {
  test("prolite ($100) → weekly window only", () => {
    const snap = parseCodexUsage(codexFixture(18_000, 604_800, "prolite"), NOW);
    assert.deepEqual(
      snap.windows.map((w) => w.label),
      ["7d"],
    );
  });
  test("prolite with only a weekly primary window → that window", () => {
    const json = codexFixture(604_800, undefined, "prolite");
    delete json.rate_limit.secondary_window;
    assert.deepEqual(
      parseCodexUsage(json, NOW).windows.map((w) => w.label),
      ["7d"],
    );
  });
  test("prolite with no weekly window → short windows kept rather than none", () => {
    const json = codexFixture(18_000, undefined, "prolite");
    delete json.rate_limit.secondary_window;
    assert.deepEqual(
      parseCodexUsage(json, NOW).windows.map((w) => w.label),
      ["5h"],
    );
  });
  test("plus ($20) and unknown plans keep both windows", () => {
    for (const plan of ["plus", "team", undefined]) {
      assert.deepEqual(
        parseCodexUsage(codexFixture(18_000, 604_800, plan), NOW).windows.map((w) => w.label),
        ["5h", "7d"],
      );
    }
  });
});

describe("T4 parseCodexUsage — edge cases", () => {
  test("3600 s → 1h; missing limit_window_seconds → primary/secondary fallback", () => {
    assert.equal(parseCodexUsage(codexFixture(3_600, 604_800), NOW).windows[0].label, "1h");
    const snap = parseCodexUsage(codexFixture(undefined, undefined), NOW);
    assert.deepEqual(
      snap.windows.map((w) => w.label),
      ["primary", "secondary"],
    );
  });
  test("window without finite used_percent is skipped", () => {
    const json = codexFixture(18_000, 604_800);
    delete json.rate_limit.primary_window.used_percent;
    const snap = parseCodexUsage(json, NOW);
    assert.deepEqual(
      snap.windows.map((w) => w.label),
      ["7d"],
    );
  });
  test("non-object / no usable window → undefined", () => {
    for (const bad of [null, undefined, 42, "x", [], {}, { rate_limit: null }, { rate_limit: {} }]) {
      assert.equal(parseCodexUsage(bad, NOW), undefined);
    }
  });
  test("windowLabel units and fallback", () => {
    assert.equal(windowLabel(18_000, "f"), "5h");
    assert.equal(windowLabel(604_800, "f"), "7d");
    assert.equal(windowLabel(3 * 86_400 + 5, "f"), "3d");
    assert.equal(windowLabel(1_800, "f"), "30m");
    assert.equal(windowLabel(undefined, "f"), "f");
    assert.equal(windowLabel(0, "f"), "f");
    assert.equal(windowLabel(Number.NaN, "f"), "f");
  });
});

describe("T5 formatCountdown", () => {
  test("now / minutes / hours+minutes / days+hours / unknown", () => {
    assert.equal(formatCountdown(NOW, NOW), "now");
    assert.equal(formatCountdown(NOW - HOUR, NOW), "now");
    assert.equal(formatCountdown(NOW + 37 * MIN, NOW), "37m");
    assert.equal(formatCountdown(NOW + 2 * HOUR + 14 * MIN, NOW), "2h14m");
    assert.equal(formatCountdown(NOW + 4 * DAY + 3 * HOUR, NOW), "4d03h");
    assert.equal(formatCountdown(undefined, NOW), "");
    assert.equal(formatCountdown(Number.NaN, NOW), "");
  });
  test("under a minute shows 1m, not 0m", () => {
    assert.equal(formatCountdown(NOW + 20_000, NOW), "1m");
  });
});

describe("T6 classifyHttpFailure", () => {
  test("401/403 → login-rejected, 429 → rate-limited, others → unavailable", () => {
    assert.equal(classifyHttpFailure(401), "login-rejected");
    assert.equal(classifyHttpFailure(403), "login-rejected");
    assert.equal(classifyHttpFailure(429), "rate-limited");
    assert.equal(classifyHttpFailure(500), "unavailable");
    assert.equal(classifyHttpFailure(404), "unavailable");
  });
});

describe("T7 nextSchedule — one 30 s retry, then the 5 min cadence (I9)", () => {
  const SEC = 1_000;
  const fail = (issue, extra = {}) => ({ ok: false, issue, ...extra });
  const r500 = fail("unavailable");
  const r429 = fail("rate-limited");

  test("constants: 5 min poll, 30 s retry; backoff machinery is gone", () => {
    assert.equal(ext.POLL_MS, 5 * MIN);
    assert.equal(ext.RETRY_MS, 30 * SEC);
    for (const gone of ["BACKOFF_MIN_MS", "BACKOFF_MAX_MS", "nextBackoffMs"]) {
      assert.equal(gone in ext, false, gone + " must not be exported");
    }
  });
  test("success → next fetch in 5 min, no retry pending", () => {
    assert.deepEqual(ext.nextSchedule(false, { ok: true }, NOW), {
      retryPending: false,
      nextFetchAtMs: NOW + 5 * MIN,
    });
  });
  test("non-429 failure of a scheduled fetch → exactly one retry in 30 s", () => {
    assert.deepEqual(ext.nextSchedule(false, r500, NOW), {
      retryPending: true,
      nextFetchAtMs: NOW + 30 * SEC,
    });
  });
  test("every non-429, non-config failure class gets the retry", () => {
    for (const issue of ["unavailable", "login-rejected", "bad-payload"]) {
      assert.deepEqual(ext.nextSchedule(false, fail(issue), NOW), {
        retryPending: true,
        nextFetchAtMs: NOW + 30 * SEC,
      });
    }
  });
  test("the retry fails → next attempt is the regular 5 min fetch, no second retry", () => {
    assert.deepEqual(ext.nextSchedule(true, r500, NOW + 30 * SEC), {
      retryPending: false,
      nextFetchAtMs: NOW + 30 * SEC + 5 * MIN,
    });
  });
  test("the retry succeeds → 5 min", () => {
    assert.deepEqual(ext.nextSchedule(true, { ok: true }, NOW + 30 * SEC), {
      retryPending: false,
      nextFetchAtMs: NOW + 30 * SEC + 5 * MIN,
    });
  });
  test("429 → no quick retry, next fetch in 5 min; also when it is the retry", () => {
    assert.deepEqual(ext.nextSchedule(false, r429, NOW), { retryPending: false, nextFetchAtMs: NOW + 5 * MIN });
    assert.deepEqual(ext.nextSchedule(true, r429, NOW + 30 * SEC), {
      retryPending: false,
      nextFetchAtMs: NOW + 30 * SEC + 5 * MIN,
    });
  });
  test("Retry-After is ignored (even when huge or zero)", () => {
    for (const retryAfterSec of [0, 1, 86_400]) {
      assert.equal(ext.nextSchedule(false, { ...r429, retryAfterSec }, NOW).nextFetchAtMs, NOW + 5 * MIN);
      assert.equal(ext.nextSchedule(false, { ...r500, retryAfterSec }, NOW).nextFetchAtMs, NOW + 30 * SEC);
    }
  });
  test("config issues (no request was made) get no quick retry", () => {
    for (const issue of ["not-logged-in"]) {
      assert.deepEqual(ext.nextSchedule(false, fail(issue), NOW), {
        retryPending: false,
        nextFetchAtMs: NOW + 5 * MIN,
      });
    }
  });
  test("sequence: 500 → +30 s retry 500 → +5 min → 500 → +30 s again (a new scheduled cycle)", () => {
    const a = ext.nextSchedule(false, r500, NOW);
    assert.equal(a.nextFetchAtMs, NOW + 30 * SEC);
    const b = ext.nextSchedule(a.retryPending, r500, a.nextFetchAtMs);
    assert.equal(b.nextFetchAtMs, a.nextFetchAtMs + 5 * MIN);
    const c = ext.nextSchedule(b.retryPending, r500, b.nextFetchAtMs);
    assert.equal(c.nextFetchAtMs, b.nextFetchAtMs + 30 * SEC);
  });
});

const fullCards = () => [
  {
    title: "Claude",
    stale: false,
    last: parseAnthropicUsage(ANTHROPIC_FIXTURE, NOW),
  },
  {
    title: "OpenAI",
    stale: false,
    last: parseCodexUsage(codexFixture(18_000, 604_800), NOW),
  },
];

describe("T8 renderPanelLines", () => {
  test("two full cards at width 30: every plain line <= 30 cols, <= PANEL_MAX_HEIGHT lines", () => {
    const lines = renderPanelLines(fullCards(), PANEL_WIDTH, NOW, plain);
    assert.ok(lines.length <= PANEL_MAX_HEIGHT, `${lines.length} lines`);
    for (const line of lines) assert.ok(cols(line) <= PANEL_WIDTH, `too wide: ${line}`);
    assert.ok(lines.some((l) => l.includes("Claude")));
    assert.ok(lines.some((l) => l.includes("OpenAI")));
    assert.ok(lines.some((l) => l.includes("5h ━━╸") && l.includes("13%")));
    assert.ok(lines.some((l) => l.includes("7d") && l.includes("2%")));
  });
  test("four full cards (3 + 3 + 4 + 2 body lines): exactly 14 lines, none truncated, each <= 30 cols", () => {
    const cards = [
      ...fullCards(),
      { title: "OpenCode Go", stale: false, last: parseOpenCodeGoUsage(OPENCODE_GO_FIXTURE, NOW) },
      { title: "DeepSeek", stale: false, last: parseDeepSeekBalance(deepseekFixture([usdInfo("12.34")]), NOW) },
    ];
    const lines = renderPanelLines(cards, PANEL_WIDTH, NOW, plain);
    assert.equal(lines.length, 14);
    for (const line of lines) assert.ok(cols(line) <= PANEL_WIDTH, `too wide: ${line}`);
    assert.ok(lines.some((l) => l.includes("mo") && l.includes("41%")));
    assert.ok(lines.some((l) => l.includes("bal") && l.includes("$12.34")));
    assert.ok(lines[lines.length - 2].includes("$12.34"), "last card's row is the last body line");
  });
  test("stale suffix with age present only when stale", () => {
    const fresh = renderPanelLines(fullCards(), PANEL_WIDTH, NOW, plain).join("\n");
    assert.ok(!fresh.includes("stale"));
    const cards = fullCards();
    cards[0].stale = true;
    cards[0].last.fetchedAtMs = NOW - 12 * MIN;
    const lines = renderPanelLines(cards, PANEL_WIDTH, NOW, plain);
    assert.ok(lines.some((l) => l.includes("Claude stale 12m")));
    for (const line of lines) assert.ok(cols(line) <= PANEL_WIDTH);
  });
  test("stale title shows a compact <1m age when the snapshot is under a minute old", () => {
    const cards = fullCards();
    cards[0].stale = true;
    cards[0].last.fetchedAtMs = NOW - 31_000;
    const lines = renderPanelLines(cards, PANEL_WIDTH, NOW, plain);
    assert.ok(lines.some((l) => l.includes("Claude stale <1m")));
    for (const line of lines) assert.ok(cols(line) <= PANEL_WIDTH);
  });
  test("issue-only cards: title plus one reason line each; height stays bounded", () => {
    const cards = [
      { title: "Claude", stale: false, issue: "rate-limited" },
      { title: "OpenAI", stale: false, issue: "unavailable" },
    ];
    const lines = renderPanelLines(cards, PANEL_WIDTH, NOW, plain);
    // top border + 2 × (title + reason) + bottom border
    assert.equal(lines.length, 6);
    assert.ok(lines[2].includes("rate limited"));
    assert.ok(lines[4].includes("unavailable"));
  });
  test("paint is applied but plain text still fits (painted segments are clipped by plain width)", () => {
    const tagged = (kind, text) => `<${kind}>${text}</${kind}>`;
    const lines = renderPanelLines(fullCards(), PANEL_WIDTH, NOW, tagged);
    assert.ok(lines.some((l) => l.includes("<success>")));
    const strip = (l) => l.replace(/<\/?[a-z]+>/g, "");
    for (const line of lines) assert.equal(cols(strip(line)), PANEL_WIDTH);
  });
  test("tiny width never overflows", () => {
    for (const line of renderPanelLines(fullCards(), 12, NOW, plain)) assert.ok(cols(line) <= 12);
  });
});

describe("T9 codexAccountId", () => {
  test("valid claim → id", () => {
    const token = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-fake-123" } });
    assert.equal(codexAccountId(token), "acct-fake-123");
  });
  test("malformed tokens → undefined, never throws", () => {
    const cases = [
      "",
      "onlyone",
      "a.b",
      "a.b.c.d",
      "a.!!!notbase64!!!.c",
      `a.${Buffer.from("not json").toString("base64url")}.c`,
      fakeJwt({}),
      fakeJwt({ "https://api.openai.com/auth": {} }),
      fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: 42 } }),
      fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "" } }),
      fakeJwt(["array"]),
    ];
    for (const token of cases) assert.equal(codexAccountId(token), undefined, token);
  });
});

describe("T10 render never leaks anything but fixed reasons", () => {
  const issues = [
    "not-logged-in",
    "login-rejected",
    "rate-limited",
    "unavailable",
    "bad-payload",
  ];
  const FIXED = [
    "not logged in",
    "login rejected",
    "rate limited",
    "unavailable",
    "unexpected reply",
    "no data yet",
    "no balance",
    "no USD balance",
    "limited",
    "no limit",
  ];
  test("each CardIssue renders only fixed text; fake token absent", () => {
    for (const issue of issues) {
      for (const title of ["Claude", "OpenAI", "OpenCode Go", "DeepSeek"]) {
        // A hostile extra property must not reach the output.
        const card = { title, stale: false, issue, token: FAKE_TOKEN };
        const lines = renderPanelLines([card], PANEL_WIDTH, NOW, plain);
        const text = lines.join("\n");
        assert.ok(!text.includes(FAKE_TOKEN), `token leaked for ${issue}`);
        assert.ok(!text.includes("sk-ant"), `token fragment leaked for ${issue}`);
        const body = lines.slice(1, -1).map((l) => l.slice(1, -1).trim());
        for (const line of body.slice(1)) {
          assert.ok(FIXED.includes(line), `non-fixed reason line for ${issue}: "${line}"`);
        }
      }
    }
  });
});

describe("T12 parseDeepSeekBalance", () => {
  test("CNY + USD → the USD entry's amount, whichever comes first", () => {
    for (const infos of [
      [cnyInfo("99.00"), usdInfo("12.34")],
      [usdInfo("12.34"), cnyInfo("99.00")],
    ]) {
      const snap = parseDeepSeekBalance(deepseekFixture(infos), NOW);
      assert.equal(snap.fetchedAtMs, NOW);
      assert.deepEqual(snap.windows, []);
      assert.deepEqual(snap.balance, { currency: "USD", amount: 12.34, available: true });
    }
  });
  test("CNY-only → no amount, availability kept", () => {
    const snap = parseDeepSeekBalance(deepseekFixture([cnyInfo("5.00")], false), NOW);
    assert.deepEqual(snap.balance, { currency: "USD", available: false });
    assert.equal("amount" in snap.balance, false);
  });
  test("empty balance_infos → no amount", () => {
    assert.deepEqual(parseDeepSeekBalance(deepseekFixture([]), NOW).balance, { currency: "USD", available: true });
  });
  test("is_available false is carried through", () => {
    assert.equal(parseDeepSeekBalance(deepseekFixture([usdInfo("0.00")], false), NOW).balance.available, false);
  });
  test("negative amount clamps to 0; a finite number is accepted", () => {
    assert.equal(parseDeepSeekBalance(deepseekFixture([usdInfo("-1.50")]), NOW).balance.amount, 0);
    assert.equal(parseDeepSeekBalance(deepseekFixture([usdInfo(7.5)]), NOW).balance.amount, 7.5);
    assert.equal(parseDeepSeekBalance(deepseekFixture([usdInfo("110")]), NOW).balance.amount, 110);
    assert.equal(parseDeepSeekBalance(deepseekFixture([usdInfo("9".repeat(308))]), NOW).balance.amount, 1e308);
  });
  test("malformed USD amount → undefined (bad-payload)", () => {
    const overflow = "9".repeat(400); // a decimal string that converts to ±Infinity (I8)
    for (const bad of ["12abc", "", "Infinity", "1e3", " 1.0", null, undefined, Number.NaN, Infinity, {}, [], overflow, "-" + overflow]) {
      assert.equal(parseDeepSeekBalance(deepseekFixture([usdInfo(bad)]), NOW), undefined, String(bad).slice(0, 12));
    }
  });
  test("missing is_available / non-array balance_infos / non-object → undefined", () => {
    assert.equal(parseDeepSeekBalance({ balance_infos: [usdInfo("1.00")] }, NOW), undefined);
    assert.equal(parseDeepSeekBalance({ is_available: "true", balance_infos: [] }, NOW), undefined);
    assert.equal(parseDeepSeekBalance({ is_available: true, balance_infos: {} }, NOW), undefined);
    assert.equal(parseDeepSeekBalance({ is_available: true }, NOW), undefined);
    for (const bad of [null, undefined, 42, "x", []]) assert.equal(parseDeepSeekBalance(bad, NOW), undefined);
  });
  test("non-object entries and lowercase currency are not USD", () => {
    const snap = parseDeepSeekBalance(deepseekFixture([null, "x", { currency: "usd", total_balance: "3.00" }]), NOW);
    assert.equal(snap.balance.amount, undefined);
  });
});

describe("T13 balance rows", () => {
  const card = (balance, extra = {}) => ({
    title: "DeepSeek",
    stale: false,
    last: { windows: [], balance, fetchedAtMs: NOW },
    ...extra,
  });
  const bodyOf = (cards) => renderPanelLines(cards, PANEL_WIDTH, NOW, plain).slice(1, -1).map((l) => l.slice(1, -1).trimEnd());
  test("available USD amount → ` bal   $<amount>`", () => {
    assert.deepEqual(bodyOf([card({ currency: "USD", amount: 12.34, available: true })]), [" DeepSeek", " bal   $12.34"]);
  });
  test("unavailable with an amount → amount then `no balance`; ≤ 0 shows $0.00", () => {
    assert.deepEqual(bodyOf([card({ currency: "USD", amount: 0, available: false })]), [" DeepSeek", " bal    $0.00 no balance"]);
  });
  test("no USD entry → `no USD balance`, or `no balance` when also unavailable", () => {
    assert.deepEqual(bodyOf([card({ currency: "USD", available: true })]), [" DeepSeek", " no USD balance"]);
    assert.deepEqual(bodyOf([card({ currency: "USD", available: false })]), [" DeepSeek", " no balance"]);
  });
  test("paint: amount success when available, error when not; reason in error", () => {
    const tagged = (kind, text) => `<${kind}>${text}</${kind}>`;
    const ok = renderPanelLines([card({ currency: "USD", amount: 1, available: true })], PANEL_WIDTH, NOW, tagged);
    assert.ok(ok.some((l) => l.includes("<success> bal    $1.00</success>")));
    const bad = renderPanelLines([card({ currency: "USD", amount: 1, available: false })], PANEL_WIDTH, NOW, tagged);
    assert.ok(bad.some((l) => l.includes("<error> bal    $1.00</error><error> no balance</error>")));
  });
  test("every balance line fits in 30 columns, including a six-digit amount", () => {
    for (const [amount, available] of [[123456.78, false], [0, true], [9.9, false]]) {
      for (const line of renderPanelLines([card({ currency: "USD", amount, available })], PANEL_WIDTH, NOW, plain)) {
        assert.ok(cols(line) <= PANEL_WIDTH, `too wide: ${line}`);
      }
    }
  });
  test("a stale balance card keeps its last balance and shows the stale title", () => {
    const lines = renderPanelLines(
      [card({ currency: "USD", amount: 5, available: true }, { stale: true, issue: "unavailable" })],
      PANEL_WIDTH,
      NOW,
      plain,
    );
    const text = lines.join("\n");
    assert.ok(text.includes("DeepSeek stale <1m") || text.includes("DeepSeek stale"));
    assert.ok(text.includes("$5.00"));
  });
});

describe("T11 parseOpenCodeGoUsage", () => {
  test("rolling / weekly / monthly → 5h 5 / 7d 46 / mo 41 with resets", () => {
    const snap = parseOpenCodeGoUsage(OPENCODE_GO_FIXTURE, NOW);
    assert.equal(snap.fetchedAtMs, NOW);
    assert.deepEqual(
      snap.windows.map((w) => [w.label, w.usedPercent, w.resetsAtMs, w.limited]),
      [
        ["5h", 5, Date.parse("2026-10-08T19:10:07.880Z"), undefined],
        ["7d", 46, Date.parse("2026-10-12T00:00:00.880Z"), undefined],
        ["mo", 41, Date.parse("2026-10-30T05:27:23.880Z"), undefined],
      ],
    );
    assert.equal(snap.balance, undefined);
  });
  test("a missing window is skipped; unknown keys ignored", () => {
    const snap = parseOpenCodeGoUsage(
      { usage: { weekly: { percent: 10 }, monthly: { percent: 20 }, daily: { percent: 99 } }, plan: "go" },
      NOW,
    );
    assert.deepEqual(
      snap.windows.map((w) => [w.label, w.usedPercent]),
      [
        ["7d", 10],
        ["mo", 20],
      ],
    );
    assert.equal("resetsAtMs" in snap.windows[0], false);
  });
  test("non-finite or string percent skips the window; bad resetsAt drops only the countdown", () => {
    const snap = parseOpenCodeGoUsage(
      {
        usage: {
          rolling: { percent: "5" },
          weekly: { percent: Infinity },
          monthly: { percent: 30, resetsAt: "not a date" },
        },
      },
      NOW,
    );
    assert.deepEqual(snap.windows, [{ label: "mo", usedPercent: 30 }]);
  });
  test("nothing usable → undefined", () => {
    for (const bad of [
      null,
      undefined,
      42,
      "x",
      [],
      {},
      { usage: null },
      { usage: [] },
      { usage: {} },
      { usage: { rolling: null, weekly: { percent: "x" } } },
    ]) {
      assert.equal(parseOpenCodeGoUsage(bad, NOW), undefined);
    }
  });
  test("percent clamped to 0..100", () => {
    const snap = parseOpenCodeGoUsage({ usage: { rolling: { percent: 140 }, weekly: { percent: -3 } } }, NOW);
    assert.deepEqual(
      snap.windows.map((w) => w.usedPercent),
      [100, 0],
    );
  });
  test("status rate-limited → limited:true; ok or anything else → no flag", () => {
    const snap = parseOpenCodeGoUsage(
      {
        usage: {
          rolling: { status: "rate-limited", percent: 100 },
          weekly: { status: "ok", percent: 10 },
          monthly: { status: "weird", percent: 10 },
        },
      },
      NOW,
    );
    assert.deepEqual(
      snap.windows.map((w) => w.limited),
      [true, undefined, undefined],
    );
  });
});

describe("T13 limited rows", () => {
  const limitedCard = () => ({
    title: "OpenCode Go",
    stale: false,
    last: {
      windows: [
        { label: "5h", usedPercent: 100, resetsAtMs: NOW + 29 * DAY + 23 * HOUR, limited: true },
        { label: "7d", usedPercent: 46, resetsAtMs: NOW + 2 * HOUR },
      ],
      fetchedAtMs: NOW,
    },
  });
  test("a limited window shows `limited` in place of the bar; others keep the bar", () => {
    const body = renderPanelLines([limitedCard()], PANEL_WIDTH, NOW, plain).slice(1, -1).map((l) => l.slice(1, -1).trimEnd());
    assert.deepEqual(body, [" OpenCode Go", " 5h limited            100%", " 7d ━━━━━━━━╸─────────  46%"]);
  });
  test("below 7 bar cells a limited row falls back to the bar, then to the percent alone", () => {
    for (const w of [4, 12, 16, 18, 19, 20]) {
      for (const line of renderPanelLines([limitedCard()], w, NOW, plain)) assert.ok(cols(line) <= w, `${w}: ${line}`);
    }
    assert.equal(renderPanelLines([limitedCard()], 19, NOW, plain)[2], "│ 5h limited 100% │");
    assert.equal(renderPanelLines([limitedCard()], 18, NOW, plain)[2], "│ 5h ━━━━━━ 100% │");
  });
  test("limited window paints percent and marker in error, even below 80%", () => {
    const tagged = (kind, text) => `<${kind}>${text}</${kind}>`;
    const card = limitedCard();
    card.last.windows[0].usedPercent = 10;
    const lines = renderPanelLines([card], PANEL_WIDTH, NOW, tagged);
    assert.ok(
      lines.some(
        (l) => l.includes("<error>5h</error>") && l.includes("<error>limited           </error>") && l.includes("<error> 10%</error>"),
      ),
    );
  });
  test("limited rows fit in 30 columns", () => {
    for (const line of renderPanelLines([limitedCard()], PANEL_WIDTH, NOW, plain)) assert.ok(cols(line) <= PANEL_WIDTH);
  });
});

describe("T14 size constants", () => {
  test("panel is 16 lines tall (2 borders + 4 + 4 + 4 + 2 body) and needs 6 rows of headroom", () => {
    assert.equal(PANEL_MAX_HEIGHT, 16);
    assert.equal(MIN_TERM_ROWS, 22);
    assert.equal(MIN_TERM_ROWS, PANEL_MAX_HEIGHT + 6);
    assert.equal(PANEL_WIDTH, 30);
    assert.equal(ext.MIN_TERM_COLS, 100);
  });
});

describe("T10 balance and limited cards render only fixed text", () => {
  test("hostile extra properties and a DeepSeek-style key never reach the output", () => {
    const key = "sk-deepseek-FAKE-0123456789";
    const cards = [
      {
        title: "DeepSeek",
        stale: false,
        token: key,
        last: { windows: [], balance: { currency: "USD", available: false, token: key }, fetchedAtMs: NOW },
      },
      {
        title: "OpenCode Go",
        stale: false,
        token: key,
        last: { windows: [{ label: "5h", usedPercent: 100, limited: true, token: key }], fetchedAtMs: NOW },
      },
      { title: "DeepSeek", stale: false, token: key },
    ];
    for (const card of cards) {
      const text = renderPanelLines([card], PANEL_WIDTH, NOW, plain).join("\n");
      assert.ok(!text.includes(key) && !text.includes("sk-"), "token leaked");
    }
    assert.ok(renderPanelLines([cards[0]], PANEL_WIDTH, NOW, plain).join("\n").includes("no balance"));
    assert.ok(renderPanelLines([cards[2]], PANEL_WIDTH, NOW, plain).join("\n").includes("no data yet"));
  });
});

const deepseekReply = (total) => new Response(JSON.stringify(deepseekFixture([usdInfo(total)])), { status: 200 });

/** Drives the real default export through Pi's public API only: fake pi/ctx, stubbed fetch, fake key, no network. */
function startPanel(t, { isConfigured, apiKey, fetchImpl, stage = "shown", offline = true }) {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", fetchImpl);
  const prevOffline = process.env.PI_OFFLINE;
  if (offline) process.env.PI_OFFLINE = "1"; // no automatic fetch: only manual refresh drives state
  else delete process.env.PI_OFFLINE;
  t.after(() => {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
  });
  const handlers = {};
  const notices = [];
  const commands = {};
  ext.default({ on: (e, h) => (handlers[e] = h), registerCommand: (n, c) => (commands[n] = c), registerShortcut: () => {} });
  let render;
  let visible;
  /** One record per `custom()` call: completion/hide/setHidden counts plus manual factory/onHandle drivers. */
  const panels = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    modelRegistry: {
      getProviderAuthStatus: (id) => ({ configured: isConfigured(id) }),
      getProviderAuth: async (id) => {
        const k = apiKey(id);
        return k ? { auth: { apiKey: k } } : undefined;
      },
    },
    ui: {
      notify: (msg) => notices.push(msg),
      // stage: "shown" = factory + onHandle now; "factory" = factory only; "none" = neither (driven later).
      custom: (factory, opts) => {
        const panel = { done: 0, hide: 0, setHidden: 0 };
        panels.push(panel);
        const handle = { hide: () => panel.hide++, setHidden: () => panel.setHidden++ };
        panel.runFactory = () => {
          render = factory({ requestRender() {} }, { fg: (_k, s) => s }, {}, () => panel.done++).render;
          visible = opts.overlayOptions.visible;
        };
        panel.runOnHandle = () => opts.onHandle(handle);
        if (stage !== "none") panel.runFactory();
        if (stage === "shown") panel.runOnHandle();
        return new Promise(() => {});
      },
    },
  };
  handlers.session_start({}, ctx);
  t.after(() => handlers.session_shutdown());
  return {
    ctx,
    advance: (ms) => {
      now += ms;
    },
    refresh: () => commands["usage-panel"].handler("refresh", ctx),
    command: (arg) => commands["usage-panel"].handler(arg, ctx),
    start: () => handlers.session_start({}, ctx),
    shutdown: () => handlers.session_shutdown(),
    panels,
    notice: () => notices.at(-1),
    body: () => render(PANEL_WIDTH).slice(1, -1).map((l) => l.slice(1, -1).trimEnd()),
    visible: () => visible(120, 40),
  };
}

describe("T15 logout resets provider state (I11)", () => {
  test("logout then re-configure with no key → plain `not logged in`, old balance gone", async (t) => {
    let configured = true;
    let key = "sk-deepseek-FAKE-0123456789";
    const panel = startPanel(t, {
      isConfigured: (id) => id === "deepseek" && configured,
      apiKey: () => key,
      fetchImpl: async () => deepseekReply("12.34"),
    });
    await panel.refresh();
    assert.deepEqual(panel.body(), [" DeepSeek", " bal   $12.34"]);
    panel.advance(31_000);
    configured = false;
    await panel.refresh();
    assert.equal(panel.visible(), false);
    panel.advance(31_000);
    configured = true;
    key = undefined;
    await panel.refresh();
    assert.deepEqual(panel.body(), [" DeepSeek", " not logged in"]);
  });

  test("logout drops the old issue too: first fetch after re-login shows `no data yet` while in flight", async (t) => {
    let configured = true;
    let fetchImpl = async () => deepseekReply("12.34");
    const panel = startPanel(t, {
      isConfigured: (id) => id === "deepseek" && configured,
      apiKey: () => "sk-deepseek-FAKE-0123456789",
      fetchImpl: (...args) => fetchImpl(...args),
    });
    await panel.refresh();
    panel.advance(31_000);
    fetchImpl = async () => new Response("", { status: 500 });
    await panel.refresh();
    assert.deepEqual(panel.body(), [" DeepSeek stale <1m", " bal   $12.34"]);
    panel.advance(31_000);
    configured = false;
    await panel.refresh();
    panel.advance(31_000);
    configured = true;
    let release;
    const gate = new Promise((r) => (release = r));
    fetchImpl = async () => {
      await gate;
      return deepseekReply("1.00");
    };
    const pending = panel.refresh();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(panel.body(), [" DeepSeek", " no data yet"]);
    release();
    await pending;
    assert.deepEqual(panel.body(), [" DeepSeek", " bal    $1.00"]);
  });

  test("logout inside the 30 s cooldown: immediate refresh hides the card and replies `no providers configured`", async (t) => {
    let configured = true;
    let requests = 0;
    const panel = startPanel(t, {
      isConfigured: (id) => id === "deepseek" && configured,
      apiKey: () => "sk-deepseek-FAKE-0123456789",
      fetchImpl: async () => {
        requests++;
        return deepseekReply("12.34");
      },
    });
    await panel.refresh();
    assert.deepEqual(panel.body(), [" DeepSeek", " bal   $12.34"]);
    assert.equal(panel.notice(), "usage panel: DeepSeek: refreshed");
    configured = false; // no clock advance
    await panel.refresh();
    assert.equal(panel.notice(), "usage panel: no providers configured");
    assert.equal(panel.visible(), false);
    assert.deepEqual(panel.body(), []);
    assert.equal(requests, 1);
  });

  test("the 30 s gap still throttles real requests across logout and re-login", async (t) => {
    let configured = true;
    let requests = 0;
    const panel = startPanel(t, {
      isConfigured: (id) => id === "deepseek" && configured,
      apiKey: () => "sk-deepseek-FAKE-0123456789",
      fetchImpl: async () => {
        requests++;
        return deepseekReply("12.34");
      },
    });
    await panel.refresh();
    assert.equal(requests, 1);
    panel.advance(10_000);
    await panel.refresh();
    assert.equal(panel.notice(), "usage panel: DeepSeek: fetched 10s ago, skipped");
    assert.equal(requests, 1);
    configured = false;
    await panel.refresh();
    assert.equal(panel.notice(), "usage panel: no providers configured");
    assert.equal(panel.visible(), false);
    panel.advance(5_000);
    configured = true;
    await panel.refresh();
    assert.equal(requests, 1);
    assert.equal(panel.notice(), "usage panel: DeepSeek: fetched 15s ago, skipped");
    assert.deepEqual(panel.body(), [" DeepSeek", " no data yet"]);
    panel.advance(16_000);
    await panel.refresh();
    assert.equal(requests, 2);
    assert.equal(panel.notice(), "usage panel: DeepSeek: refreshed");
    assert.deepEqual(panel.body(), [" DeepSeek", " bal   $12.34"]);
  });

  test("logout while a fetch is in flight: refresh hides the card and the late reply is discarded", async (t) => {
    let configured = true;
    let release;
    const gate = new Promise((r) => (release = r));
    const panel = startPanel(t, {
      isConfigured: (id) => id === "deepseek" && configured,
      apiKey: () => "sk-deepseek-FAKE-0123456789",
      fetchImpl: async () => {
        await gate;
        return deepseekReply("12.34");
      },
    });
    const first = panel.refresh();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(panel.body(), [" DeepSeek", " no data yet"]);
    configured = false;
    await panel.refresh();
    assert.equal(panel.notice(), "usage panel: no providers configured");
    assert.equal(panel.visible(), false);
    release();
    await first;
    assert.equal(panel.notice(), "usage panel: no providers configured");
    assert.equal(panel.visible(), false);
    assert.deepEqual(panel.body(), []);
  });
});

describe("T16 shutdown completes the overlay via done(), never hide() (I3)", () => {
  const deepseekOnly = {
    isConfigured: (id) => id === "deepseek",
    apiKey: () => "sk-deepseek-FAKE-0123456789",
    fetchImpl: async () => deepseekReply("12.34"),
  };

  test("(1) start → shutdown: done once, hide never; a second shutdown changes nothing", (t) => {
    const panel = startPanel(t, deepseekOnly);
    const [p] = panel.panels;
    assert.equal(p.done, 0);
    panel.shutdown();
    assert.deepEqual([p.done, p.hide], [1, 0]);
    panel.shutdown();
    assert.deepEqual([p.done, p.hide], [1, 0]);
  });

  test("(2) shutdown after the factory, before onHandle; a late onHandle touches nothing", async (t) => {
    const panel = startPanel(t, { ...deepseekOnly, stage: "factory" });
    const [p] = panel.panels;
    await panel.command("hide"); // hiddenWanted = true: an unguarded late handle would get setHidden(true)
    panel.shutdown();
    p.runOnHandle();
    assert.deepEqual([p.done, p.hide, p.setHidden], [1, 0, 0]);
  });

  test("(3) factory deferred until after shutdown: the factory completes itself, once", (t) => {
    const panel = startPanel(t, { ...deepseekOnly, stage: "none" });
    const [p] = panel.panels;
    panel.shutdown();
    assert.equal(p.done, 0);
    p.runFactory();
    assert.deepEqual([p.done, p.hide], [1, 0]);
    panel.shutdown();
    assert.deepEqual([p.done, p.hide], [1, 0]);
  });

  test("(4) a second session_start completes the first panel only; the second ends at its own shutdown", (t) => {
    const panel = startPanel(t, deepseekOnly);
    panel.start();
    const [first, second] = panel.panels;
    assert.deepEqual([first.done, first.hide], [1, 0]);
    assert.deepEqual([second.done, second.hide], [0, 0]);
    panel.shutdown();
    assert.deepEqual([first.done, second.done, second.hide], [1, 1, 0]);
  });

  test("(5) no fetch on any tick after shutdown", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let requests = 0;
    const panel = startPanel(t, {
      ...deepseekOnly,
      offline: false,
      fetchImpl: async () => {
        requests++;
        return deepseekReply("12.34");
      },
    });
    const settle = () => new Promise((r) => setImmediate(r));
    await settle();
    assert.equal(requests, 1); // the session_start microtask fetch
    panel.advance(ext.POLL_MS);
    t.mock.timers.tick(ext.TICK_MS);
    await settle();
    assert.equal(requests, 2); // control: a live session does fetch on the tick
    panel.shutdown();
    panel.advance(ext.POLL_MS * 2);
    t.mock.timers.tick(ext.TICK_MS * 2);
    await settle();
    assert.equal(requests, 2);
    assert.deepEqual([panel.panels[0].done, panel.panels[0].hide], [1, 0]);
  });
});

// Redacted shapes of the corporate replies (recorded 2026-11-10; amounts are examples, not account data).
const usdMinor = (minor) => ({ amount_minor: minor, currency: "USD", exponent: 2 });
const CLAUDE_CORPORATE = {
  five_hour: null,
  seven_day: null,
  spend: { used: usdMinor(31225), limit: usdMinor(135000), percent: 23 },
  extra_usage: { used_credits: 31225, monthly_limit: 135000, utilization: 23.13 },
};
const OPENAI_CORPORATE = {
  rate_limit: null,
  spend_control: {
    individual_limit: { unit: "credit", limit: "34000", used: "361.73", used_percent: 1, remaining_percent: 99, reset_at: 1_796_083_201 },
  },
};
const near = (actual, expected, msg) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-6, `${msg}: got ${actual}, want ${expected}`);
const NOV_1 = Date.UTC(2026, 10, 1);

describe("T17 parseAnthropicUsage — monthly spend", () => {
  test("corporate spend with null windows; reset is the next UTC month start", () => {
    const s = parseAnthropicUsage(CLAUDE_CORPORATE, NOW);
    assert.deepEqual(s.windows, []);
    near(s.spend.used, 312.25, "used");
    near(s.spend.limit, 1350, "limit");
    near(s.spend.usedPercent, (312.25 / 1350) * 100, "percent");
    assert.equal(s.spend.unit, "USD");
    assert.equal(s.spend.resetsAtMs, NOV_1);
  });
  test("December rolls the reset into January", () => {
    assert.equal(parseAnthropicUsage(CLAUDE_CORPORATE, Date.UTC(2026, 11, 31, 23, 59)).spend.resetsAtMs, Date.UTC(2027, 0, 1));
  });
  test("windows and spend together are both kept; windows alone carry no spend", () => {
    const s = parseAnthropicUsage({ ...ANTHROPIC_FIXTURE, spend: CLAUDE_CORPORATE.spend }, NOW);
    assert.deepEqual(s.windows.map((w) => w.label), ["5h", "7d"]);
    near(s.spend.used, 312.25, "used");
    assert.equal("spend" in parseAnthropicUsage(ANTHROPIC_FIXTURE, NOW), false);
  });
  test("missing or zero limit gives the amount without a percent", () => {
    for (const limit of [undefined, usdMinor(0)]) {
      const s = parseAnthropicUsage({ spend: { used: usdMinor(500), limit } }, NOW);
      near(s.spend.used, 5, "used");
      assert.equal(s.spend.limit, undefined);
      assert.equal(s.spend.usedPercent, undefined);
    }
  });
  test("non-USD, bad exponent or non-finite minor amount and no windows → undefined", () => {
    for (const used of [
      { amount_minor: 1, currency: "EUR", exponent: 2 },
      { amount_minor: 1, currency: "USD", exponent: 7 },
      { amount_minor: 1, currency: "USD", exponent: 1.5 },
      { amount_minor: Infinity, currency: "USD", exponent: 2 },
      { amount_minor: "100", currency: "USD", exponent: 2 },
      null,
    ]) {
      assert.equal(parseAnthropicUsage({ spend: { used } }, NOW), undefined, JSON.stringify(used));
    }
  });
  test("spend over the limit clamps the percent to 100", () => {
    near(parseAnthropicUsage({ spend: { used: usdMinor(2000), limit: usdMinor(1000) } }, NOW).spend.usedPercent, 100, "percent");
  });
});

describe("T18 parseCodexUsage — spend_control", () => {
  test("corporate spend_control with null rate_limit; reset_at seconds → ms", () => {
    const s = parseCodexUsage(OPENAI_CORPORATE, NOW);
    assert.deepEqual(s.windows, []);
    near(s.spend.used, 361.73, "used");
    near(s.spend.limit, 34000, "limit");
    near(s.spend.usedPercent, (361.73 / 34000) * 100, "percent");
    assert.equal(s.spend.unit, "credits");
    assert.equal(s.spend.resetsAtMs, 1_796_083_201_000);
  });
  test("windows and spend together; a weekly-only plan still drops the short window", () => {
    const json = { ...codexFixture(18_000, 604_800, "prolite"), spend_control: OPENAI_CORPORATE.spend_control };
    const s = parseCodexUsage(json, NOW);
    assert.deepEqual(s.windows.map((w) => w.label), ["7d"]);
    near(s.spend.used, 361.73, "used");
  });
  test("zero limit gives no percent", () => {
    const s = parseCodexUsage({ spend_control: { individual_limit: { limit: "0", used: "5" } } }, NOW);
    near(s.spend.used, 5, "used");
    assert.equal(s.spend.usedPercent, undefined);
    assert.equal(s.spend.limit, undefined);
  });
  test("unparseable amounts and an empty reply → undefined", () => {
    for (const used of ["1e3", " 5", "", null, "9".repeat(400)]) {
      assert.equal(parseCodexUsage({ spend_control: { individual_limit: { limit: "34000", used } } }, NOW), undefined, String(used).slice(0, 8));
    }
    assert.equal(parseCodexUsage({ rate_limit: null, spend_control: null }, NOW), undefined);
  });
});

describe("T20 bar and spend rows", () => {
  const winCard = (pct, label = "5h") => ({ title: "Claude", stale: false, last: { windows: [{ label, usedPercent: pct }], fetchedAtMs: NOW } });
  const spendCard = (title, spend) => ({ title, stale: false, last: { windows: [], spend, fetchedAtMs: NOW } });
  const bar = (pct) => renderPanelLines([winCard(pct)], PANEL_WIDTH, NOW, plain)[2];
  test("half-cell rounding at 0%, 0.4%, ~1%, 13%, 100% and clamped 250%", () => {
    assert.equal(bar(0), "│ 5h ──────────────────   0% │");
    assert.equal(bar(0.4), "│ 5h ──────────────────   0% │");
    assert.equal(bar(1.13), "│ 5h ╸─────────────────   1% │");
    assert.equal(bar(13), "│ 5h ━━╸───────────────  13% │");
    assert.equal(bar(100), "│ 5h ━━━━━━━━━━━━━━━━━━ 100% │");
    assert.equal(bar(250), "│ 5h ━━━━━━━━━━━━━━━━━━ 100% │");
  });
  test("the spend row has no label and a 3-cell wider bar", () => {
    const lines = renderPanelLines(
      [spendCard("Claude", { used: 319.49, limit: 1350, usedPercent: (319.49 / 1350) * 100, unit: "USD" })],
      PANEL_WIDTH,
      NOW,
      plain,
    );
    assert.deepEqual(lines.slice(1, -1), ["│ Claude                     │", "│ ━━━━━────────────────  24% │"]);
  });
  test("a card with windows and spend keeps window labels; the spend row follows them", () => {
    const card = { title: "OpenAI", stale: false, last: parseCodexUsage({ ...codexFixture(18_000, 604_800), spend_control: OPENAI_CORPORATE.spend_control }, NOW) };
    assert.deepEqual(renderPanelLines([card], PANEL_WIDTH, NOW, plain).slice(1, -1), [
      "│ OpenAI                     │",
      "│ 5h ━━━━━━━╸──────────  42% │",
      "│ 7d ━╸────────────────   7% │",
      "│ ╸────────────────────   1% │",
    ]);
  });
  test("colours by role and threshold", () => {
    const tag = (kind, text) => `<${kind}>${text}</>`;
    const lines = renderPanelLines([spendCard("Claude", { used: 1, limit: 4, usedPercent: 24, unit: "USD" })], PANEL_WIDTH, NOW, tag);
    assert.equal(lines[1], "│<accent> Claude</>                     │");
    assert.equal(lines[2], "│ <success>━━━━━</><dim>────────────────</> <success> 24%</> │");
    const hot = { title: "Claude", stale: true, last: { windows: [{ label: "5h", usedPercent: 85 }, { label: "7d", usedPercent: 50 }], fetchedAtMs: NOW } };
    const hotLines = renderPanelLines([hot], PANEL_WIDTH, NOW, tag);
    assert.ok(hotLines[1].startsWith("│<warning> Claude stale <1m</>"));
    assert.ok(hotLines[2].includes("<error>5h</>") && hotLines[2].includes("<error> 85%</>"));
    assert.ok(hotLines[3].includes("<warning>7d</>") && hotLines[3].includes("<warning> 50%</>"));
  });
  test("a no-limit spend row carries no percent", () => {
    const lines = renderPanelLines([spendCard("Claude", { used: 5, unit: "USD" })], PANEL_WIDTH, NOW, plain);
    assert.deepEqual(lines.slice(1, -1), [
      "│ Claude                     │",
      "│ no limit                   │",
    ]);
  });
  test("a stale spend card shows its age; the bar row is unchanged", () => {
    const card = { ...spendCard("Claude", { used: 1, limit: 4, usedPercent: 24, unit: "USD" }), stale: true };
    card.last.fetchedAtMs = NOW - 12 * MIN;
    const lines = renderPanelLines([card], PANEL_WIDTH, NOW, plain);
    assert.equal(lines[1], "│ Claude stale 12m           │");
    assert.equal(lines[2], "│ ━━━━━────────────────  24% │");
  });
});

const fourCards = () => [
  { title: "Claude", stale: false, last: parseAnthropicUsage({ ...ANTHROPIC_FIXTURE, spend: { used: usdMinor(31949), limit: usdMinor(135000) } }, NOW) },
  {
    title: "OpenAI",
    stale: false,
    last: parseCodexUsage({ ...codexFixture(18_000, 604_800), spend_control: OPENAI_CORPORATE.spend_control }, NOW),
  },
  {
    title: "OpenCode Go",
    stale: false,
    last: parseOpenCodeGoUsage(
      { usage: { rolling: { status: "rate-limited", percent: 100 }, weekly: { status: "ok", percent: 46 }, monthly: { status: "ok", percent: 81 } } },
      NOW,
    ),
  },
  { title: "DeepSeek", stale: false, last: parseDeepSeekBalance(deepseekFixture([usdInfo("12.34")]), NOW) },
];

describe("T21 four full cards", () => {
  test("worst case (4 + 4 + 4 + 2 body lines) at PANEL_WIDTH: exactly PANEL_MAX_HEIGHT lines, none truncated", () => {
    const lines = renderPanelLines(fourCards(), PANEL_WIDTH, NOW, plain);
    assert.deepEqual(lines, [
      "╭────────────────────────────╮",
      "│ Claude                     │",
      "│ 5h ━━╸───────────────  13% │",
      "│ 7d ╸─────────────────   2% │",
      "│ ━━━━━────────────────  24% │",
      "│ OpenAI                     │",
      "│ 5h ━━━━━━━╸──────────  42% │",
      "│ 7d ━╸────────────────   7% │",
      "│ ╸────────────────────   1% │",
      "│ OpenCode Go                │",
      "│ 5h limited            100% │",
      "│ 7d ━━━━━━━━╸─────────  46% │",
      "│ mo ━━━━━━━━━━━━━━╸───  81% │",
      "│ DeepSeek                   │",
      "│ bal   $12.34               │",
      "╰────────────────────────────╯",
    ]);
    assert.equal(lines.length, PANEL_MAX_HEIGHT);
  });
  test("every width 4..30: within width and height, characters ASCII plus ╭╮╰╯─│━╸", () => {
    for (let w = 4; w <= PANEL_WIDTH; w++) {
      const lines = renderPanelLines(fourCards(), w, NOW, plain);
      assert.ok(lines.length <= PANEL_MAX_HEIGHT, `${w}: ${lines.length} lines`);
      for (const line of lines) {
        assert.ok(cols(line) <= w, `${w}: ${line}`);
        assert.match(line, /^[\x20-\x7e╭╮╰╯─│━╸]*$/);
      }
    }
  });
  test("the four stale cards still fit at PANEL_WIDTH", () => {
    const cards = fourCards().map((c) => ({ ...c, stale: true, last: { ...c.last, fetchedAtMs: NOW - 3 * DAY } }));
    const lines = renderPanelLines(cards, PANEL_WIDTH, NOW, plain);
    assert.equal(lines.length, PANEL_MAX_HEIGHT);
    for (const line of lines) assert.ok(cols(line) <= PANEL_WIDTH, line);
    assert.ok(lines.includes("│ OpenCode Go stale 3d00h    │"));
  });
});

describe("T22 provider list", () => {
  test("card order is Claude, OpenAI, OpenCode Go, DeepSeek", () => {
    assert.deepEqual(
      PROVIDERS.map((p) => [p.id, p.title]),
      [
        ["anthropic", "Claude"],
        ["openai-codex", "OpenAI"],
        ["opencode-go", "OpenCode Go"],
        ["deepseek", "DeepSeek"],
      ],
    );
  });
  test("every endpoint is https; each request carries Pi's getProviderAuth key as a Bearer token to its own endpoint", async (t) => {
    for (const p of PROVIDERS) assert.ok(p.url.startsWith("https://"), p.url);
    const requests = [];
    const panel = startPanel(t, {
      isConfigured: () => true,
      apiKey: (id) => "FAKE-" + id,
      fetchImpl: async (url, init) => {
        requests.push([url, init.headers.Authorization]);
        return new Response("", { status: 500 });
      },
    });
    await panel.refresh();
    assert.deepEqual(requests.sort(), [
      ["https://api.anthropic.com/api/oauth/usage", "Bearer FAKE-anthropic"],
      ["https://api.deepseek.com/user/balance", "Bearer FAKE-deepseek"],
      ["https://chatgpt.com/backend-api/wham/usage", "Bearer FAKE-openai-codex"],
      ["https://opencode.ai/zen/go/v1/usage", "Bearer FAKE-opencode-go"],
    ]);
  });
});

describe("T24 Pi's getProviderAuth has no panel deadline; the request has its own; shutdown stops the request", () => {
  const settle = () => new Promise((r) => setImmediate(r));
  const never = () => new Promise(() => {});

  test("a getProviderAuth that has not settled has no panel deadline: the provider stays in flight and is never asked twice", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let requests = 0;
    const panel = startPanel(t, {
      isConfigured: (id) => id === "deepseek",
      apiKey: () => "unused",
      fetchImpl: async () => {
        requests++;
        return deepseekReply("1.00");
      },
    });
    const lookup = t.mock.method(panel.ctx.modelRegistry, "getProviderAuth", never);
    let done = false;
    void panel.refresh().then(() => (done = true));
    await settle();
    t.mock.timers.tick(3 * ext.FETCH_TIMEOUT_MS);
    await settle();
    assert.equal(done, false, "the first refresh is still waiting for Pi");
    panel.advance(ext.MANUAL_MIN_GAP_MS);
    await panel.refresh();
    assert.equal(panel.notice(), "usage panel: DeepSeek: fetch in progress");
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(requests, 0);
    assert.deepEqual(panel.body(), [" DeepSeek", " no data yet"]);
  });

  test("a slow getProviderAuth still gets its request, and the request has its own deadline", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let release;
    const gate = new Promise((r) => (release = r));
    const signals = [];
    const panel = startPanel(t, {
      isConfigured: (id) => id === "deepseek",
      apiKey: () => "unused",
      fetchImpl: (_url, init) => {
        signals.push(init.signal);
        return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
      },
    });
    t.mock.method(panel.ctx.modelRegistry, "getProviderAuth", async () => {
      await gate;
      return { auth: { apiKey: "sk-deepseek-FAKE-0123456789" } };
    });
    let done = false;
    const pending = panel.refresh().then(() => (done = true));
    await settle();
    t.mock.timers.tick(2 * ext.FETCH_TIMEOUT_MS);
    release();
    await settle();
    assert.equal(signals.length, 1, "the request starts once Pi answers");
    assert.equal(signals[0].aborted, false);
    t.mock.timers.tick(ext.FETCH_TIMEOUT_MS - 1);
    await settle();
    assert.equal(done, false);
    t.mock.timers.tick(1);
    await pending;
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(panel.body(), [" DeepSeek", " unavailable"]);
  });

  test("session shutdown while Pi's credential lookup is pending: no fetch starts once the lookup settles", async (t) => {
    for (const shutdown of [false, true]) {
      await t.test(shutdown ? "shutdown" : "control: no shutdown", async (t2) => {
        let release;
        const gate = new Promise((r) => (release = r));
        let requests = 0;
        const panel = startPanel(t2, {
          isConfigured: (id) => id === "deepseek",
          apiKey: () => "unused",
          fetchImpl: async () => {
            requests++;
            return deepseekReply("12.34");
          },
        });
        // A key that would authorize the request: only the shutdown keeps it from being sent.
        t2.mock.method(panel.ctx.modelRegistry, "getProviderAuth", async () => {
          await gate;
          return { auth: { apiKey: "sk-deepseek-FAKE-0123456789" } };
        });
        const pending = panel.refresh();
        await settle();
        if (shutdown) panel.shutdown();
        release();
        await pending;
        await settle();
        assert.equal(requests, shutdown ? 0 : 1);
      });
    }
  });
});

describe("T25 bar rows size the bar from the rendered label", () => {
  test("a Codex reply without limit_window_seconds renders primary / secondary with the exact percent at PANEL_WIDTH", () => {
    const reply = JSON.parse(JSON.stringify(codexFixture(undefined, undefined)));
    const card = { title: "OpenAI", stale: false, last: parseCodexUsage(reply, NOW) };
    assert.deepEqual(renderPanelLines([card], PANEL_WIDTH, NOW, plain), [
      "╭────────────────────────────╮",
      "│ OpenAI                     │",
      "│ primary ━━━━━╸───────  42% │",
      "│ secondary ━──────────   7% │",
      "╰────────────────────────────╯",
    ]);
  });
  test("labels of 1 to 9 characters keep the bar, the percent and the right margin at PANEL_WIDTH", () => {
    for (let n = 1; n <= 9; n++) {
      for (const limited of [false, true]) {
        const label = "x".repeat(n);
        const card = { title: "OpenAI", stale: false, last: { windows: [{ label, usedPercent: 100, limited }], fetchedAtMs: NOW } };
        const line = renderPanelLines([card], PANEL_WIDTH, NOW, plain)[2];
        assert.equal(cols(line), PANEL_WIDTH, line);
        assert.ok(line.startsWith("│ " + label + " "), line);
        assert.ok(line.endsWith(" 100% │"), line);
      }
    }
  });
});
