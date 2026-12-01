import { describe, expect, it } from "vitest";
import {
  decodeEventFrames,
  encodeCheckpointFrame,
  encodeInputFrame,
} from "./ui-frames";

function record(kind: number, session: string, seq: number | null, payload: number[]): number[] {
  const sessionBytes = Array.from(new TextEncoder().encode(session));
  const seqBytes = seq === null ? [] : [
    seq & 0xff, (seq >>> 8) & 0xff, (seq >>> 16) & 0xff, (seq >>> 24) & 0xff,
    0, 0, 0, 0,
  ];
  const body = [kind, sessionBytes.length, ...sessionBytes, ...seqBytes, ...payload];
  const length = body.length;
  return [length & 0xff, (length >>> 8) & 0xff, (length >>> 16) & 0xff, (length >>> 24) & 0xff, ...body];
}

describe("ui frames", () => {
  it("decodes batched output and checkpoint records", () => {
    const bytes = new Uint8Array([
      ...record(1, "s-1", 70000, [27, 91, 65]),
      ...record(2, "s-1", null, [104, 105]),
    ]);
    const events = decodeEventFrames(bytes.buffer);
    expect(events).toEqual([
      { event: "output", data: { session_id: "s-1", start_seq: 70000, bytes: new Uint8Array([27, 91, 65]) } },
      { event: "checkpoint_chunk", data: { session_id: "s-1", bytes: new Uint8Array([104, 105]) } },
    ]);
  });

  it("rejects truncated records", () => {
    const bytes = new Uint8Array(record(1, "s", 1, [1, 2, 3]).slice(0, -1));
    expect(() => decodeEventFrames(bytes.buffer)).toThrow();
  });

  it("encodes upstream input with a 64-bit lease", () => {
    const frame = encodeInputFrame("ab", 2 ** 32 + 5, new TextEncoder().encode("中"));
    expect(Array.from(frame)).toEqual([1, 2, 97, 98, 5, 0, 0, 0, 1, 0, 0, 0, 0xe4, 0xb8, 0xad]);
    expect(Array.from(encodeCheckpointFrame("a", new Uint8Array([9])))).toEqual([2, 1, 97, 9]);
  });
});
