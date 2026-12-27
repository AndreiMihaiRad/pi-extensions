import { describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { createServer as createH2Server, type ServerHttp2Stream } from "node:http2";
import { createServer as createTcpServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { __testInternals } from "./proxy.js";

// Connect v1 as implemented at 4ebc8d9: flags + uint32 BE length + payload.
test("split Connect data and normal end are delivered once at every byte boundary", () => {
  const wire = Buffer.from([0, 0, 0, 0, 2, 8, 7, 2, 0, 0, 0, 2, 123, 125]);
  for (let split = 1; split < wire.length; split++) {
    const events: string[] = [];
    const push = __testInternals.createConnectFrameParser(
      data => events.push(`data:${Buffer.from(data).toString("hex")}`),
      end => events.push(`end:${Buffer.from(end)}`),
    );
    push(wire.subarray(0, split));
    expect(events).toEqual(split < 7 ? [] : ["data:0807"]);
    push(wire.subarray(split));
    push(wire);
    expect(events).toEqual(["data:0807", "end:{}"]);
  }
});

function runBridge(port: number, unary = false) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./h2-bridge.mjs", import.meta.url))], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      PI_CURSOR_BRIDGE_INITIAL_TIMEOUT_MS: "3000",
      PI_CURSOR_BRIDGE_ACTIVITY_TIMEOUT_MS: "3000",
      PI_CURSOR_BRIDGE_PING_INTERVAL_MS: "25",
      PI_CURSOR_BRIDGE_PING_TIMEOUT_MS: "100",
    },
  });
  let stderr = "";
  const output: Buffer[] = [];
  child.stdout.on("data", chunk => output.push(chunk));
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const finished = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => resolve({ code, stderr }));
  });
  const config = Buffer.from(JSON.stringify({
    accessToken: "synthetic-fixture", url: `http://127.0.0.1:${port}`, unary,
    path: unary ? "/agent.v1.AgentService/GetUsableModels" : undefined,
  }));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(config.length);
  child.stdin.write(Buffer.concat([prefix, config]));
  if (unary) child.stdin.end(Buffer.alloc(4));
  return { child, finished, output };
}

function h2Frame(type: number, flags: number, stream: number, body = Buffer.alloc(0)) {
  const header = Buffer.alloc(9);
  header.writeUIntBE(body.length, 0, 3);
  header[3] = type;
  header[4] = flags;
  header.writeUInt32BE(stream, 5);
  return Buffer.concat([header, body]);
}

test.each([true, false])("local HTTP/2 header contract (unary=%s)", async unary => {
  const server = createH2Server();
  let observed: Record<string, unknown> | undefined;
  server.on("stream", (stream, headers) => {
    observed = {
      method: headers[":method"], path: headers[":path"], type: headers["content-type"],
      connect: headers["connect-protocol-version"], te: headers.te,
      version: headers["x-cursor-client-version"], client: headers["x-cursor-client-type"],
      ghost: headers["x-ghost-mode"], requestId: headers["x-request-id"],
      syntheticAuth: headers.authorization === "Bearer synthetic-fixture",
    };
    (stream as ServerHttp2Stream).respond({ ":status": 200 });
    stream.resume();
    stream.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const { child, finished } = runBridge(address.port, unary);
  try {
    expect((await finished).code).toBe(0);
    expect(observed).toEqual({
      method: "POST", path: `/agent.v1.AgentService/${unary ? "GetUsableModels" : "Run"}`,
      type: unary ? "application/proto" : "application/connect+proto",
      connect: unary ? undefined : "1", te: "trailers", version: "cli-2026.01.09-231024f",
      client: "cli", ghost: "true", syntheticAuth: true,
      requestId: expect.stringMatching(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
    });
  } finally {
    child.kill();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe("HTTP/2 keepalive bridge", () => {
  test.each([401, 429, 503])("reports HTTP %i before close without forwarding error bytes", async status => {
    const server = createH2Server();
    server.on("stream", stream => {
      (stream as ServerHttp2Stream).respond({ ":status": status });
      stream.end(status === 429 ? "" : '{"error":"synthetic"}');
      stream.resume();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const { child, finished, output } = runBridge(address.port);
    try {
      const result = await finished;
      expect(result.code).toBe(0);
      expect(result.stderr).toContain(`"status":${status}`);
      expect(output).toHaveLength(0);
    } finally {
      child.kill();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("sends real PING frames and completes cleanly when acknowledged", async () => {
    const server = createH2Server();
    let stream: ServerHttp2Stream | undefined;
    let pings = 0;
    const sessions = new Set<import("node:http2").ServerHttp2Session>();
    server.on("session", session => {
      sessions.add(session);
      session.on("ping", () => {
        pings++;
        if (pings === 3) stream?.end("fixture");
      });
    });
    server.on("stream", next => {
      const incoming = next as ServerHttp2Stream;
      stream = incoming;
      incoming.respond({ ":status": 200 });
      incoming.resume();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const { child, finished, output } = runBridge(address.port);
    try {
      const result = await finished;
      expect(result.code).toBe(0);
      expect(Buffer.concat(output)).toEqual(Buffer.from("\x00\x00\x00\x07fixture"));
      expect(pings).toBeGreaterThanOrEqual(3);
      expect(result.stderr).not.toContain('"reason":"timeout"');
    } finally {
      child.kill();
      for (const session of sessions) session.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 7000);

  test("terminates promptly when a peer never acknowledges PING", async () => {
    let pings = 0;
    const sockets = new Set<Socket>();
    const server = createTcpServer(socket => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.write(h2Frame(4, 0, 0)); // server SETTINGS
      let pending = Buffer.alloc(0);
      let preface = false;
      socket.on("data", chunk => {
        pending = Buffer.concat([pending, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
        if (!preface) {
          if (pending.length < 24) return;
          pending = pending.subarray(24);
          preface = true;
        }
        while (pending.length >= 9) {
          const length = pending.readUIntBE(0, 3);
          if (pending.length < 9 + length) return;
          const type = pending[3]!;
          const flags = pending[4]!;
          const stream = pending.readUInt32BE(5) & 0x7fffffff;
          pending = pending.subarray(9 + length);
          if (type === 4 && !(flags & 1)) socket.write(h2Frame(4, 1, 0));
          if (type === 1) socket.write(h2Frame(1, 4, stream, Buffer.from([0x88]))); // :status 200
          if (type === 6 && !(flags & 1)) pings++; // deliberately omit PING ACK
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const { child, finished } = runBridge(address.port);
    const started = Date.now();
    try {
      const result = await finished;
      expect(result.code).toBe(2);
      expect(pings).toBeGreaterThan(0);
      expect(Date.now() - started).toBeLessThan(2500);
      expect(result.stderr).toContain('"reason":"timeout"');
    } finally {
      child.kill();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 7000);
});
