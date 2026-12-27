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
    assert.ok(lines.some((l) => l.includes("5h") && l.includes("13%") && l.includes("2h19m")));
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
  test("a limited window ends with ` limited`; others do not", () => {
    const body = renderPanelLines([limitedCard()], PANEL_WIDTH, NOW, plain).slice(1, -1).map((l) => l.slice(1, -1).trimEnd());
    assert.deepEqual(body, [" OpenCode Go", " 5h  100% 29d23h limited", " 7d   46% 2h00m"]);
  });
  test("limited window paints percent and marker in error, even below 80%", () => {
    const tagged = (kind, text) => `<${kind}>${text}</${kind}>`;
    const card = limitedCard();
    card.last.windows[0].usedPercent = 10;
    const lines = renderPanelLines([card], PANEL_WIDTH, NOW, tagged);
    assert.ok(lines.some((l) => l.includes("<error> 5h   10%</error>") && l.includes("<error> limited</error>")));
  });
  test("limited rows fit in 30 columns", () => {
    for (const line of renderPanelLines([limitedCard()], PANEL_WIDTH, NOW, plain)) assert.ok(cols(line) <= PANEL_WIDTH);
  });
});

describe("T14 size constants", () => {
  test("panel is 14 lines tall (2 borders + 3 + 3 + 4 + 2 body) and needs 6 rows of headroom", () => {
    assert.equal(PANEL_MAX_HEIGHT, 14);
    assert.equal(MIN_TERM_ROWS, 20);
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
