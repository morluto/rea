/** Domain tests for the TOC payload header parser: header facts parsed from
 * the 16-byte release head
 * (or the 24-byte `KAYKAY!` debug head); `toc_size = 0` is not a Nuitka
 * payload, a head that does not fit the payload is a format failure, and
 * `toc_size` above the 256 MiB fixed ceiling is a non-raisable limit.
 */
import { describe, expect, it } from "vitest";

import {
  emptyTocPayload,
  NUITKA_TOC_MAX_BYTES,
  tocPayload,
  type NuitkaTocFixtureEntry,
} from "./NuitkaStream.fixture.js";
import { parseNuitkaPayloadHeader } from "./NuitkaPayloadHeaderParser.js";

const file = (name: string, content: string): NuitkaTocFixtureEntry => ({
  name,
  content: Buffer.from(content, "utf8"),
});

describe("nuitka TOC payload header parser", () => {
  it("parses the release head as two u64s without any magic", async () => {
    const payload = tocPayload({
      entries: [file("a", "x"), file("b", "yy")],
    });

    const result = parseNuitkaPayloadHeader(payload);

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.tocSize).toBe(28);
    expect(result.bodySize).toBe(3);
    expect(result.debugPrefix).toBe(false);
    expect(result.headerByteLength).toBe(16);
  });

  it("admits the 8-byte KAYKAY! debug prefix ahead of the head", async () => {
    const payload = tocPayload({
      entries: [file("a", "x")],
      debugPrefix: true,
    });

    const result = parseNuitkaPayloadHeader(payload);

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.debugPrefix).toBe(true);
    expect(result.headerByteLength).toBe(24);
    expect(result.tocSize).toBe(14);
    expect(result.bodySize).toBe(1);
  });

  it("rejects an empty TOC as not a Nuitka payload", async () => {
    const result = parseNuitkaPayloadHeader(emptyTocPayload());

    expect(result.status).toBe("format");
  });

  it("reports the 256 MiB ceiling as a fixed, non-raisable limit", async () => {
    // Only the header field breaches the ceiling; the TOC bytes itself
    // stay tiny, so no 256 MiB buffer is ever allocated.
    const payload = tocPayload({
      entries: [file("a", "x")],
      tocSizeOverride: NUITKA_TOC_MAX_BYTES + 1,
    });

    const result = parseNuitkaPayloadHeader(payload);

    expect(result.status).toBe("limit");
    if (result.status !== "limit") return;
    expect(result.tocSize).toBe(BigInt(NUITKA_TOC_MAX_BYTES + 1));
    expect(result.canIncrease).toBe(false);
  });

  it("keeps a toc_size beyond the exact integer range exact in the limit verdict", () => {
    const payload = Buffer.alloc(16);
    payload.writeBigUInt64LE(9007199254740993n, 0);
    payload.writeBigUInt64LE(1n, 8);

    const result = parseNuitkaPayloadHeader(payload);

    expect(result.status).toBe("limit");
    if (result.status !== "limit") return;
    expect(result.tocSize).toBe(9007199254740993n);
  });

  it("rejects a body_size beyond the exact integer range instead of rounding it", () => {
    const payload = Buffer.alloc(16);
    payload.writeBigUInt64LE(1n, 0);
    payload.writeBigUInt64LE(9007199254740993n, 8);

    const result = parseNuitkaPayloadHeader(payload);

    expect(result.status).toBe("format");
    if (result.status !== "format") return;
    expect(result.reason).toContain("9007199254740993");
  });

  it("rejects payloads shorter than the 16-byte head", async () => {
    const result = parseNuitkaPayloadHeader(Buffer.alloc(12, 0x11));

    expect(result.status).toBe("format");
  });

  it("rejects a debug head whose u64 pair is truncated", async () => {
    const payload = tocPayload({
      entries: [file("a", "x")],
      debugPrefix: true,
    });

    const result = parseNuitkaPayloadHeader(payload.subarray(0, 20));

    expect(result.status).toBe("format");
  });
});
