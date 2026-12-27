import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { request, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { connect } from "node:net";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __testInternals,
  cleanupAllSessionState,
  getProxyAuthToken,
  getProxyPort,
  MAX_PROXY_BODY_BYTES,
  setBridgeFactoryForTests,
  startProxy,
  stopProxy,
  type BridgeFactory,
} from "./proxy.ts";
import { appendPrivateLog, createDebugLogger, isDebugLoggingEnabled } from "./secure-log.ts";
import { refreshCursorToken } from "./auth.ts";

const validBody = JSON.stringify({ model: "default", messages: [{ role: "user", content: "synthetic test" }] });
let credentialCalls = 0;
let bridgeCalls = 0;
let temp: string | undefined;

beforeEach(() => {
  credentialCalls = 0;
  bridgeCalls = 0;
  vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG", "0");
  setBridgeFactoryForTests(() => {
    bridgeCalls++;
    let alive = true;
    return {
      get alive() { return alive; },
      proc: { kill: () => { alive = false; return true; } },
      write() {}, end() { alive = false; }, unref() {}, onData() {},
      onClose(callback) { queueMicrotask(() => { alive = false; callback(0); }); },
      getStderr: () => ({}),
    };
  });
});

afterEach(() => {
  stopProxy();
  setBridgeFactoryForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (temp) {
    for (const name of readdirSync(temp)) unlinkSync(join(temp, name));
    rmdirSync(temp);
    temp = undefined;
  }
});

async function start(): Promise<number> {
  return startProxy(async () => { credentialCalls++; return "synthetic-upstream-token"; });
}

function headers(extra: OutgoingHttpHeaders = {}): OutgoingHttpHeaders {
  return { "Content-Type": "application/json", Authorization: `Bearer ${getProxyAuthToken()}`, ...extra };
}

function send(port: number, options: {
  headers?: OutgoingHttpHeaders;
  body?: string | Buffer;
  chunks?: Buffer[];
  path?: string;
  method?: string;
} = {}): Promise<{ status: number; body: string; headers: IncomingMessage["headers"] }> {
  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const req = request({
      hostname: "127.0.0.1", port,
      path: options.path ?? "/v1/chat/completions", method: options.method ?? "POST",
      headers: options.headers ?? headers(),
    }, (res) => {
      responseStarted = true;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }));
      res.on("error", reject);
    });
    req.on("error", (error) => { if (!responseStarted) reject(error); });
    if (options.chunks) {
      for (const chunk of options.chunks) req.write(chunk);
      req.end();
    } else req.end(options.body ?? validBody);
  });
}

function sendRaw(port: number, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(raw));
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(5000, () => socket.destroy(new Error("Test request timed out")));
  });
}

function expectNoUpstream(): void {
  expect(credentialCalls).toBe(0);
  expect(bridgeCalls).toBe(0);
  expect(__testInternals.conversationStates.size).toBe(0);
}

describe("proxy ingress security", () => {
  test("generates one 256 bit secret per instance and rotates after stop", async () => {
    expect(() => getProxyAuthToken()).toThrow("not running");
    const [port, samePort] = await Promise.all([start(), start()]);
    expect(port).toBe(samePort);
    const old = getProxyAuthToken();
    expect(old).toMatch(/^[0-9a-f]{64}$/);
    expect(await start()).toBe(port);
    expect(getProxyAuthToken()).toBe(old);
    stopProxy();
    expect(getProxyPort()).toBeUndefined();
    expect(() => getProxyAuthToken()).toThrow("not running");
    const next = await start();
    expect(getProxyAuthToken()).not.toBe(old);
    expect((await send(next, { headers: headers({ Authorization: `Bearer ${old}` }) })).status).toBe(401);
    expectNoUpstream();
  });

  test.each([undefined, "Bearer wrong", `Bearer ${"0".repeat(64)}`, "cursor-proxy"])("rejects missing or wrong bearer %s before JSON parsing", async (authorization) => {
    const port = await start();
    const result = await send(port, { body: "not json", headers: {
      "Content-Type": "application/json", ...(authorization ? { Authorization: authorization } : {}),
    } });
    expect(result.status).toBe(401);
    expect(result.headers["access-control-allow-origin"]).toBeUndefined();
    expect(result.body).not.toContain(getProxyAuthToken());
    expectNoUpstream();
  });

  test("rejects duplicate authorization headers", async () => {
    const port = await start();
    const auth = `Authorization: Bearer ${getProxyAuthToken()}\r\n`;
    const response = await sendRaw(port, `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${auth}${auth}Content-Type: application/json\r\nContent-Length: 0\r\n\r\n`);
    expect(response).toContain("401 Unauthorized");
    expectNoUpstream();
  });

  test.each(["https://example.com", "null", ""])("rejects every Origin header including %s", async (Origin) => {
    const port = await start();
    expect((await send(port, { headers: headers({ Origin }) })).status).toBe(403);
    expectNoUpstream();
  });

  test.each(["localhost", "example.com", "127.0.0.1:1"])("rejects unexpected Host %s", async (Host) => {
    const port = await start();
    expect((await send(port, { headers: headers({ Host }) })).status).toBe(403);
    expectNoUpstream();
  });

  test("rejects duplicate Host headers", async () => {
    const port = await start();
    const response = await sendRaw(port, `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: example.com\r\nAuthorization: Bearer ${getProxyAuthToken()}\r\nContent-Type: application/json\r\nContent-Length: 0\r\n\r\n`);
    expect(response).toContain("403 Forbidden");
    expectNoUpstream();
  });

  test.each(["text/plain", "application/x-www-form-urlencoded", "application/json; charset=latin1"])("rejects media type %s", async (contentType) => {
    const port = await start();
    expect((await send(port, { headers: headers({ "Content-Type": contentType }) })).status).toBe(415);
    expectNoUpstream();
  });

  test("requires a media type and rejects unsupported content encoding", async () => {
    const port = await start();
    expect((await send(port, { headers: { Authorization: `Bearer ${getProxyAuthToken()}` } })).status).toBe(415);
    expect((await send(port, { headers: headers({ "Content-Encoding": "gzip" }) })).status).toBe(415);
    expectNoUpstream();
  });

  test.each(["{", "null", "[]", "{}", JSON.stringify({ model: 42, messages: [] }), JSON.stringify({ model: "default", messages: {} }), JSON.stringify({ model: "default", messages: [null] }), JSON.stringify({ model: "default", messages: [{ role: "user", content: 42 }] }), JSON.stringify({ model: "default", messages: [{ role: "user", content: [null] }] }), JSON.stringify({ model: "default", messages: [{ role: "user", content: "hello" }], reasoning_effort: {} }), JSON.stringify({ model: "default", messages: [{ role: "user", content: "hello" }], tools: {} })])("rejects malformed JSON or obvious shape errors: %s", async (body) => {
    const port = await start();
    expect((await send(port, { body })).status).toBe(400);
    expectNoUpstream();
  });

  test.each([
    { messages: [{ role: "developer", content: "synthetic" }] },
    { messages: [{ role: "system", content: "synthetic" }] },
    { messages: [{ role: "user", content: "" }] },
  ])("rejects unsupported roles or missing user input before resolving credentials: %j", async ({ messages }) => {
    const port = await start();
    expect((await send(port, { body: JSON.stringify({ model: "default", messages }) })).status).toBe(400);
    expectNoUpstream();
  });

  test("a client aborted mid-body never resolves credentials and leaves the proxy usable", async () => {
    const port = await start();
    await new Promise<void>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(`POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${getProxyAuthToken()}\r\nContent-Type: application/json\r\nContent-Length: 10000\r\n\r\n{`, () => socket.destroy());
      });
      socket.once("close", () => resolve());
      socket.once("error", reject);
    });
    expect((await send(port, { method: "GET", path: "/v1/models", body: "" })).status).toBe(200);
    expectNoUpstream();
  });

  test("rejects an oversized declared body without waiting for content", async () => {
    const port = await start();
    const response = await sendRaw(port, `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${getProxyAuthToken()}\r\nContent-Type: application/json\r\nContent-Length: ${MAX_PROXY_BODY_BYTES + 1}\r\n\r\n`);
    expect(response).toContain("413 Payload Too Large");
    expectNoUpstream();
  });

  test("bounds chunked bodies by bytes rather than trusting Content-Length", async () => {
    const port = await start();
    const chunk = Buffer.alloc(1024 * 1024, "x");
    const response = await send(port, { headers: headers({ "Transfer-Encoding": "chunked" }), chunks: [...Array.from({ length: 32 }, () => chunk), Buffer.from("x")] });
    expect(response.status).toBe(413);
    expectNoUpstream();
  });

  test("malformed Content-Length is rejected by the HTTP parser", async () => {
    const port = await start();
    const response = await sendRaw(port, `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${getProxyAuthToken()}\r\nContent-Length: nope\r\n\r\n`);
    expect(response).toContain("400 Bad Request");
    expectNoUpstream();
  });

  test("models route also requires authentication but never resolves upstream credentials", async () => {
    const port = await start();
    expect((await send(port, { method: "GET", path: "/v1/models", headers: {}, body: "" })).status).toBe(401);
    expect((await send(port, { method: "GET", path: "/v1/models", body: "" })).status).toBe(200);
    expectNoUpstream();
  });

  test("valid authenticated chat still streams through a mocked bridge", async () => {
    const port = await start();
    const response = await send(port, { headers: headers({ "Content-Type": "application/json; charset=utf-8" }) });
    expect(response.status).toBe(200);
    expect(response.headers.connection).toBe("close");
    expect(response.body).toContain("[DONE]");
    expect(credentialCalls).toBe(1);
    expect(bridgeCalls).toBe(1);
  });

  test("upstream credential exceptions never reach the client or debug log", async () => {
    temp = mkdtempSync(join(tmpdir(), "cursor-security-"));
    const path = join(temp, "debug.log");
    vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG", "1");
    vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG_FILE", path);
    const secret = "synthetic-private-failure-content";
    const port = await startProxy(async () => { throw new Error(secret); });
    const response = await send(port);
    expect(response.status).toBe(500);
    expect(response.body).not.toContain(secret);
    expect(readFileSync(path, "utf8")).not.toContain(secret);
    expect(readFileSync(path, "utf8")).not.toContain(getProxyAuthToken());
    expect(bridgeCalls).toBe(0);
  });

  test("shutdown while credentials are pending cannot spawn a bridge or retain state", async () => {
    let resolveToken!: (token: string) => void;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    const port = await startProxy(() => { notifyStarted(); return new Promise((resolve) => { resolveToken = resolve; }); });
    const result = send(port).catch(() => undefined);
    await started;
    stopProxy();
    resolveToken("synthetic-token");
    await result;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(bridgeCalls).toBe(0);
    expect(() => getProxyAuthToken()).toThrow();
    expect(__testInternals.conversationStates.size).toBe(0);
  });
});

function fakeBodyRequest(): IncomingMessage {
  return Object.assign(new EventEmitter(), { headers: {}, destroyed: false, complete: false, pause: vi.fn() }) as unknown as IncomingMessage;
}

describe("bounded body cleanup", () => {
  test("aborted body rejects and removes its listeners", async () => {
    const req = fakeBodyRequest();
    const result = expect(__testInternals.readBody(req)).rejects.toMatchObject({ status: 400 });
    req.emit("data", Buffer.from("partial"));
    req.emit("aborted");
    await result;
    expect(req.eventNames()).toEqual([]);
  });

  test("body timeout is finite and clears buffered data and listeners", async () => {
    vi.useFakeTimers();
    const req = fakeBodyRequest();
    const result = expect(__testInternals.readBody(req)).rejects.toMatchObject({ status: 408 });
    req.emit("data", Buffer.from("partial"));
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(req.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("oversized body removes listeners immediately", async () => {
    const req = fakeBodyRequest();
    const result = expect(__testInternals.readBody(req)).rejects.toMatchObject({ status: 413 });
    req.emit("data", Buffer.alloc(MAX_PROXY_BODY_BYTES + 1));
    await result;
    expect(req.eventNames()).toEqual([]);
  });

  test("an in-flight bridge found only in sessionBridges is killed during cleanup", () => {
    const bridge = {
      alive: true, proc: { kill: vi.fn(() => true) }, write: vi.fn(), end: vi.fn(),
      unref: vi.fn(), onData: vi.fn(), onClose: vi.fn(), getStderr: () => ({}),
    } satisfies ReturnType<BridgeFactory>;
    __testInternals.sessionBridges.set("synthetic-session", bridge);
    __testInternals.conversationStates.set("synthetic-session", { conversationId: "synthetic", checkpoint: new Uint8Array([1]), blobStore: new Map() });
    cleanupAllSessionState();
    cleanupAllSessionState();
    expect(bridge.proc.kill).toHaveBeenCalledTimes(1);
    expect(__testInternals.sessionBridges.size).toBe(0);
    expect(__testInternals.conversationStates.size).toBe(0);
  });
});

describe("private opt-in debug logs", () => {
  beforeEach(() => { temp = mkdtempSync(join(tmpdir(), "cursor-security-log-")); });

  test("creates a 0600 regular file and appends", () => {
    const path = join(temp!, "private.log");
    appendPrivateLog(path, "one\n");
    appendPrivateLog(path, "two\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toBe("one\ntwo\n");
  });

  test("makes an existing file private before appending", () => {
    const path = join(temp!, "existing.log");
    writeFileSync(path, "old\n");
    chmodSync(path, 0o644);
    appendPrivateLog(path, "new\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("refuses a final symlink without changing its target", () => {
    const path = join(temp!, "target");
    writeFileSync(path, "do not touch");
    symlinkSync(path, join(temp!, "linked.log"));
    expect(() => appendPrivateLog(join(temp!, "linked.log"), "secret")).toThrow("Cannot safely append debug log");
    expect(readFileSync(path, "utf8")).toBe("do not touch");
  });

  test("refuses hardlinked destinations", () => {
    const path = join(temp!, "target");
    writeFileSync(path, "do not touch");
    linkSync(path, join(temp!, "linked.log"));
    expect(() => appendPrivateLog(join(temp!, "linked.log"), "secret")).toThrow();
    expect(readFileSync(path, "utf8")).toBe("do not touch");
  });

  test("debug logging stays disabled by default", async () => {
    const path = join(temp!, "disabled.log");
    vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG_FILE", path);
    const port = await start();
    expect((await send(port)).status).toBe(200);
    expect(existsSync(path)).toBe(false);
  });

  test("a failed log write never falls back to printing the payload or path", async () => {
    const path = join(temp!, "target");
    writeFileSync(path, "unchanged");
    const link = join(temp!, "linked.log");
    symlinkSync(path, link);
    vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG", "1");
    vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG_FILE", link);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const port = await start();
    const body = validBody.replace("synthetic test", "synthetic-secret-prompt");
    expect((await send(port, { body })).status).toBe(200);
    expect(stderr).toHaveBeenCalled();
    const output = JSON.stringify(stderr.mock.calls);
    expect(output).not.toContain("synthetic-secret-prompt");
    expect(output).not.toContain(link);
    expect(output).not.toContain(getProxyAuthToken());
    expect(readFileSync(path, "utf8")).toBe("unchanged");
  });

  test("enabled proxy log stays redacted and readable by the timeline viewer", async () => {
    const path = join(temp!, "pi-cursor-provider-debug-synthetic.log");
    vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG", "1");
    vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG_FILE", path);
    const port = await start();
    expect((await send(port)).status).toBe(200);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const lines = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(Object.keys(line).slice(0, 3)).toEqual(["ts", "pid", "event"]);
    expect(readFileSync(path, "utf8")).not.toContain(getProxyAuthToken());
    const viewer = fileURLToPath(new URL("./scripts/debug-log-timeline.mjs", import.meta.url));
    const summary = JSON.parse(execFileSync(process.execPath, [viewer, "--latest", "--json"], {
      env: { ...process.env, TMPDIR: temp! }, encoding: "utf8",
    }));
    expect(summary).toMatchObject({ lineCount: lines.length, parseErrors: [] });
  });

  test("shared debug logger: lazy when disabled, path selection, envelope and contained failures", () => {
    const options = { fileEnv: "SYNTHETIC_DEBUG_FILE", filePrefix: "synthetic-debug", scope: "unit", failureMessage: "synthetic failure" };
    const logger = createDebugLogger(options);
    const build = vi.fn(() => ({ value: 1 }));
    vi.stubEnv("TMPDIR", temp!);
    logger.write("disabled", build);
    expect(build).not.toHaveBeenCalled();
    expect(readdirSync(temp!)).toEqual([]);

    vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG", "true");
    logger.write("default", build);
    const [defaultName] = readdirSync(temp!);
    expect(defaultName).toMatch(new RegExp(`^synthetic-debug-\\d{4}-.*-${process.pid}\\.log$`));
    vi.stubEnv("TMPDIR", join(temp!, "elsewhere"));
    logger.write("memoized");
    expect(readFileSync(join(temp!, defaultName!), "utf8").trim().split("\n")).toHaveLength(2);

    const a = join(temp!, "a.log");
    const b = join(temp!, "b.log");
    vi.stubEnv("SYNTHETIC_DEBUG_FILE", a);
    logger.write("first", () => ({ field: "x" }));
    vi.stubEnv("SYNTHETIC_DEBUG_FILE", b);
    logger.write("second");
    const first = JSON.parse(readFileSync(a, "utf8"));
    expect(Object.keys(first)).toEqual(["ts", "pid", "scope", "event", "field"]);
    expect(first).toMatchObject({ pid: process.pid, scope: "unit", event: "first", field: "x" });
    expect(JSON.parse(readFileSync(b, "utf8")).event).toBe("second");

    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => logger.write("throws", () => { throw new Error("synthetic-secret"); })).not.toThrow();
    expect(stderr.mock.calls).toEqual([["synthetic failure"]]);
    for (const off of ["0", "false", "off", " OFF ", ""]) {
      vi.stubEnv("PI_CURSOR_PROVIDER_DEBUG", off);
      expect(isDebugLoggingEnabled()).toBe(false);
    }
  });

  test("token refresh errors include status only, never upstream response content", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("synthetic-secret-token", { status: 401 })));
    await expect(refreshCursorToken("synthetic-refresh-token")).rejects.toThrow("Cursor token refresh failed (HTTP 401)");
  });
});
