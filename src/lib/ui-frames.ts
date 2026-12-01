// Binary framing for PTY bytes between the host connection and the WebView.
// Mirrors src-tauri/src/ui_frames.rs; see there for the layout. JSON carried
// each byte as an array element (~3.5x the payload plus a parse), so output
// and checkpoint chunks travel raw while every other event stays JSON.

import type { AgentEvent, HostEvent } from "./host-transport";

const KIND_OUTPUT = 1;
const KIND_CHECKPOINT = 2;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Decode every record of one downstream binary message. */
export function decodeEventFrames(buffer: ArrayBuffer): AgentEvent[] {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const events: AgentEvent[] = [];
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const length = view.getUint32(offset, true);
    const start = offset + 4;
    const end = start + length;
    if (length < 2 || end > bytes.length) {
      throw new Error("truncated binary event frame");
    }
    const kind = bytes[start];
    const sessionLength = bytes[start + 1];
    const sessionEnd = start + 2 + sessionLength;
    const session_id = decoder.decode(bytes.subarray(start + 2, sessionEnd));
    if (kind === KIND_OUTPUT) {
      const low = view.getUint32(sessionEnd, true);
      const high = view.getUint32(sessionEnd + 4, true);
      events.push({
        event: "output",
        data: {
          session_id,
          start_seq: high * 2 ** 32 + low,
          // Copy so the record does not pin the whole batched buffer.
          bytes: bytes.slice(sessionEnd + 8, end),
        },
      });
    } else if (kind === KIND_CHECKPOINT) {
      events.push({
        event: "checkpoint_chunk",
        data: { session_id, bytes: bytes.slice(sessionEnd, end) },
      });
    } else {
      throw new Error(`unknown binary event kind ${kind}`);
    }
    offset = end;
  }
  return events;
}

/** Deliver one downstream binary message as ordinary agent events. */
export function deliverBinaryEvents(
  buffer: ArrayBuffer,
  onEvent: (event: HostEvent) => void
): void {
  for (const payload of decodeEventFrames(buffer)) {
    onEvent({ type: "agent", payload });
  }
}

function header(kind: number, sessionId: string, extra: number, payload: number) {
  const session = encoder.encode(sessionId);
  if (session.length > 255) throw new Error("session id too long for a binary frame");
  const frame = new Uint8Array(2 + session.length + extra + payload);
  frame[0] = kind;
  frame[1] = session.length;
  frame.set(session, 2);
  return { frame, offset: 2 + session.length };
}

/** Upstream PTY input for `session_id` under `leaseEpoch`. */
export function encodeInputFrame(
  sessionId: string,
  leaseEpoch: number,
  payload: Uint8Array
): Uint8Array {
  const { frame, offset } = header(KIND_OUTPUT, sessionId, 8, payload.length);
  const view = new DataView(frame.buffer);
  view.setUint32(offset, leaseEpoch % 2 ** 32, true);
  view.setUint32(offset + 4, Math.floor(leaseEpoch / 2 ** 32), true);
  frame.set(payload, offset + 8);
  return frame;
}

/** Upstream checkpoint upload chunk. */
export function encodeCheckpointFrame(sessionId: string, payload: Uint8Array): Uint8Array {
  const { frame, offset } = header(KIND_CHECKPOINT, sessionId, 0, payload.length);
  frame.set(payload, offset);
  return frame;
}
