// Connect v1 envelopes carried over HTTP/2: flags byte + uint32 BE length + payload.
// The parent/child stdin envelope (uint32 length only) lives in proxy.ts.
import type { CursorUpstreamError } from "./cursor-errors.js";

export const CONNECT_COMPRESSED_FLAG = 0b00000001;
export const CONNECT_END_STREAM_FLAG = 0b00000010;
const HEADER_BYTES = 5;

export function frameConnectMessage(data: Uint8Array, flags = 0): Buffer {
  const frame = Buffer.alloc(HEADER_BYTES + data.length);
  frame[0] = flags;
  frame.writeUInt32BE(data.length, 1);
  frame.set(data, HEADER_BYTES);
  return frame;
}

/**
 * Incremental streaming parser. Data frames are delivered in order; the first
 * end-stream frame finalizes the stream and later input is ignored. Incomplete
 * input stays buffered, so a missing end frame is the caller's premature EOF.
 */
export function createConnectFrameParser(
  onMessage: (bytes: Uint8Array) => void,
  onEndStream: (bytes: Uint8Array) => void,
): (incoming: Buffer) => void {
  let pending = Buffer.alloc(0);
  let ended = false;
  return (incoming: Buffer) => {
    if (ended) return;
    pending = Buffer.concat([pending, incoming]);
    while (pending.length >= HEADER_BYTES) {
      const flags = pending[0]!;
      const msgLen = pending.readUInt32BE(1);
      if (pending.length < HEADER_BYTES + msgLen) break;
      const messageBytes = pending.subarray(HEADER_BYTES, HEADER_BYTES + msgLen);
      pending = pending.subarray(HEADER_BYTES + msgLen);
      if (flags & CONNECT_END_STREAM_FLAG) {
        ended = true;
        pending = Buffer.alloc(0);
        onEndStream(messageBytes);
        return;
      }
      onMessage(messageBytes);
    }
  };
}

/** First uncompressed data frame of a complete unary body, or null. */
export function decodeConnectUnaryBody(payload: Uint8Array): Uint8Array | null {
  if (payload.length < HEADER_BYTES) return null;
  let offset = 0;
  while (offset + HEADER_BYTES <= payload.length) {
    const flags = payload[offset]!;
    const view = new DataView(
      payload.buffer,
      payload.byteOffset + offset,
      payload.byteLength - offset,
    );
    const messageLength = view.getUint32(1, false);
    const frameEnd = offset + HEADER_BYTES + messageLength;
    if (frameEnd > payload.length) return null;
    if ((flags & CONNECT_COMPRESSED_FLAG) !== 0) return null;
    if ((flags & CONNECT_END_STREAM_FLAG) === 0)
      return payload.subarray(offset + HEADER_BYTES, frameEnd);
    offset = frameEnd;
  }
  return null;
}

/** A chat stream that closes without an end frame did not complete. */
export const prematureEOF: CursorUpstreamError = {
  code: "premature_eof", message: "Cursor stream closed before its Connect end frame", retryable: false,
};
