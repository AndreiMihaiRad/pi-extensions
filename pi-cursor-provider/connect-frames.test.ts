import { describe, expect, test } from "vitest";
import {
  createConnectFrameParser,
  decodeConnectUnaryBody,
  frameConnectMessage,
  prematureEOF,
} from "./connect-frames.ts";
import { __testInternals } from "./proxy.ts";

// Connect v1 as implemented at 4ebc8d9: flags + uint32 BE length + payload.
// Expectations are literal bytes, independent of the production encoder.
const DATA_A = [0, 0, 0, 0, 2, 0x08, 0x07];
const DATA_B = [0, 0, 0, 0, 1, 0x2a];
const END_OK = [2, 0, 0, 0, 2, 0x7b, 0x7d];

function collect() {
  const events: string[] = [];
  const push = createConnectFrameParser(
    data => events.push(`data:${Buffer.from(data).toString("hex")}`),
    end => events.push(`end:${Buffer.from(end).toString()}`),
  );
  return { events, push };
}

describe("Connect frame encoding", () => {
  test.each([
    [[], 0, [0, 0, 0, 0, 0]],
    [[0x08, 0x07], 0, DATA_A],
    [[0x7b, 0x7d], 2, END_OK],
    [new Array(256).fill(1), 0, [0, 0, 0, 1, 0, ...new Array(256).fill(1)]],
  ])("golden bytes %#", (payload, flags, expected) => {
    expect([...frameConnectMessage(Uint8Array.from(payload), flags)]).toEqual(expected);
  });

  test("proxy exposes the same parser for existing suites", () => {
    expect(__testInternals.createConnectFrameParser).toBe(createConnectFrameParser);
  });
});

describe("Connect incremental parsing", () => {
  test("split headers and payloads deliver each frame once and in order", () => {
    const wire = Buffer.from([...DATA_A, ...DATA_B, ...END_OK]);
    for (let split = 1; split < wire.length; split++) {
      const { events, push } = collect();
      push(wire.subarray(0, split));
      push(wire.subarray(split));
      expect(events).toEqual(["data:0807", "data:2a", "end:{}"]);
    }
  });

  test("byte-at-a-time input matches coalesced input", () => {
    const wire = Buffer.from([...DATA_A, ...DATA_B, ...END_OK]);
    const { events, push } = collect();
    for (const byte of wire) push(Buffer.from([byte]));
    const coalesced = collect();
    coalesced.push(wire);
    expect(events).toEqual(coalesced.events);
  });

  test("end flag finalizes the stream and ignores trailing and later frames", () => {
    const { events, push } = collect();
    push(Buffer.from([...END_OK, ...DATA_A]));
    push(Buffer.from(DATA_B));
    push(Buffer.from(END_OK));
    expect(events).toEqual(["end:{}"]);
  });

  test("end flag is honored alongside other flag bits", () => {
    const { events, push } = collect();
    push(Buffer.from([0b11, 0, 0, 0, 0]));
    expect(events).toEqual(["end:"]);
  });

  test.each([
    ["empty", []],
    ["partial header", [2, 0]],
    ["partial payload", [2, 0, 0, 0, 2, 0x7b]],
    ["data without end", DATA_A],
  ])("incomplete input (%s) never reports an end", (_name, bytes) => {
    const { events, push } = collect();
    push(Buffer.from(bytes));
    expect(events.some(event => event.startsWith("end:"))).toBe(false);
  });

  test("missing end classifies as non-retryable premature EOF", () => {
    expect(prematureEOF).toEqual({
      code: "premature_eof", message: "Cursor stream closed before its Connect end frame", retryable: false,
    });
  });
});

describe("Connect unary decoding", () => {
  test.each([
    ["data frame", [...DATA_A, ...END_OK], [0x08, 0x07]],
    ["leading end frame skipped", [...END_OK, ...DATA_B], [0x2a]],
    ["too short", [0, 0, 0], null],
    ["truncated payload", [0, 0, 0, 0, 3, 1], null],
    ["compressed", [1, 0, 0, 0, 1, 0x2a], null],
    ["only end", END_OK, null],
  ])("%s", (_name, bytes, expected) => {
    const body = decodeConnectUnaryBody(Uint8Array.from(bytes));
    expect(body === null ? null : [...body]).toEqual(expected);
  });

  test("respects a non-zero byte offset", () => {
    const backing = Uint8Array.from([9, 9, ...DATA_B]);
    expect([...decodeConnectUnaryBody(backing.subarray(2))!]).toEqual([0x2a]);
  });
});
