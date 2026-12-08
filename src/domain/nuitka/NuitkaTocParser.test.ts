/** Domain tests for the TOC entry-stream parser. */
import { describe, expect, it } from "vitest";

import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import {
  emptyTocPayload,
  fixtureCrc32,
  NUITKA_TOC_MAX_BYTES,
  NUITKA_ZSTD_FRAME_MAGIC,
  tocPayload,
  type NuitkaTocFixtureEntry,
} from "./NuitkaStream.fixture.js";
import { parseNuitkaToc } from "./NuitkaTocParser.js";
import type { NuitkaPayloadHeaderFacts } from "./NuitkaPayloadHeaderParser.js";

const file = (name: string, content: string): NuitkaTocFixtureEntry => ({
  name,
  content: Buffer.from(content, "utf8"),
});

const headerFacts = (
  payload: Buffer,
  debugPrefix = false,
): NuitkaPayloadHeaderFacts => ({
  tocSize: Number(payload.readBigUInt64LE(debugPrefix ? 8 : 0)),
  bodySize: Number(payload.readBigUInt64LE(debugPrefix ? 16 : 8)),
  debugPrefix,
  headerByteLength: debugPrefix ? 24 : 16,
});

describe("nuitka TOC entry parser: variants and accounting", () => {
  it("parses the 12-byte variant of the default build shape", async () => {
    const payload = tocPayload({
      entries: [
        { name: "hello.bin", executable: true, content: Buffer.from("MACHO") },
        file("lib/zlib.so", "so-bytes"),
      ],
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.entryLayout).toBe("toc-without-crc32");
    expect(result.compression).toBe("none");
    expect(result.tocOffset).toBe(16);
    expect(result.bodyOffset).toBe(16 + result.tocSize);
    expect(result.entries.map((entry) => entry.sourceName)).toEqual([
      "hello.bin",
      "lib/zlib.so",
    ]);
    expect(result.entries[0]?.executable).toBe(true);
    expect(result.entries[0]?.declaredSize).toBe(5);
    expect(result.entries[0]?.contentOffset).toBe(result.bodyOffset);
    expect(result.entries[1]?.executable).toBe(false);
    expect(result.entries[1]?.crc32).toBeNull();
  });

  it("parses the 16-byte variant with per-entry CRC (caching shape)", async () => {
    const content = Buffer.from("cache-me", "utf8");
    const payload = tocPayload({
      entries: [
        { name: "a", content, crc32: fixtureCrc32(content) },
        file("b", "z"),
      ],
      entryLayout: "with-crc32",
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.entryLayout).toBe("toc-with-crc32");
    expect(result.entries[0]?.crc32).toBe(fixtureCrc32(content));
    expect(result.entries[1]?.crc32).toBe(fixtureCrc32(Buffer.from("z")));
  });

  it("keeps symlink entries without size or body consumption", async () => {
    const payload = tocPayload({
      entries: [
        file("a", "x"),
        { name: "link", linkTarget: "lib/zlib.so" },
        file("b", "yy"),
      ],
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    const link = result.entries[1];
    expect(link?.symlink).toBe(true);
    expect(link?.linkTarget).toBe("lib/zlib.so");
    expect(link?.declaredSize).toBeNull();
    expect(link?.contentOffset).toBeNull();
    // The second file's content starts after "x" (1 byte), not after a
    // phantom symlink body.
    expect(result.entries[2]?.contentOffset).toBe(result.bodyOffset + 1);
  });

  it("admits a zstd-compressed body as a single stream", async () => {
    const payload = tocPayload({
      entries: [file("a", "payload-bytes"), file("b", "more")],
      compression: "zstd",
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.compression).toBe("zstd");
    const body = payload.subarray(result.bodyOffset);
    expect(body.subarray(0, 4).equals(NUITKA_ZSTD_FRAME_MAGIC)).toBe(true);
    const decompressed = zstdDecompressSync(body);
    const declared = result.entries.reduce(
      (total, entry) => total + (entry.declaredSize ?? 0),
      0,
    );
    expect(decompressed.length).toBe(declared);
    expect(declared).toBe(result.bodySize);
  });

  it("preserves non-ASCII UTF-8 names verbatim", async () => {
    const payload = tocPayload({
      entries: [file("data/数据.txt", "中文")],
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.entries[0]?.sourceName).toBe("data/数据.txt");
  });
});

describe("nuitka TOC entry parser: fail-closed boundaries", () => {
  it("rejects a missing LAST flag (LAST must be exactly at the end)", async () => {
    const payload = tocPayload({
      entries: [file("a", "x"), file("b", "y")],
      lastFlag: "missing",
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
  });

  it("rejects an early LAST flag leaving trailing entries", async () => {
    const payload = tocPayload({
      entries: [file("a", "x"), file("b", "y"), file("c", "z")],
      lastFlag: "early",
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
    if (result.status !== "format") return;
    expect(result.entryIndex).toBe(1);
  });

  it("rejects a doubled LAST flag", async () => {
    const payload = tocPayload({
      entries: [file("a", "x"), file("b", "y")],
      lastFlag: "extra",
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
  });

  it("rejects reserved flag bits", async () => {
    const payload = tocPayload({
      entries: [file("a", "x"), file("b", "y")],
      reservedFlagEntryIndex: 0,
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
    if (result.status !== "format") return;
    expect(result.entryIndex).toBe(0);
  });

  it("rejects an empty first entry name (5.1.3.3)", async () => {
    const payload = tocPayload({
      entries: [{ name: "", content: Buffer.from("x") }, file("b", "y")],
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
    if (result.status !== "format") return;
    expect(result.entryIndex).toBe(0);
    expect(result.reason).toMatch(/empty/i);
  });

  it("rejects a body shorter than declared (accounting shortfall)", async () => {
    const payload = tocPayload({
      entries: [file("a", "xxx")],
      bodySizeOverride: 8,
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
  });

  it("rejects surplus body bytes beyond the declared size", async () => {
    const payload = tocPayload({
      entries: [file("a", "xxx")],
      bodySizeOverride: 1,
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
  });

  it("reports a body accounting failure when a symlink-only TOC parses under both layouts", async () => {
    // A symlink entry stores no CRC field, so the with- and without-CRC
    // readings are byte-identical: neither fails structurally, yet neither
    // accounts for the declared body.
    const payload = tocPayload({
      entries: [{ name: "link", linkTarget: "lib/zlib.so" }],
      bodySizeOverride: 1,
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
    if (result.status !== "format") return;
    expect(result.entryIndex).toBeNull();
    // The head is 16 bytes; the body starts right after the declared TOC.
    expect(result.offset).toBe(Number(payload.readBigUInt64LE(0)) + 16);
  });

  it("reports a TOC range past the payload end as truncated", async () => {
    const payload = tocPayload({
      entries: [file("a", "x")],
      tocSizeOverride: NUITKA_TOC_MAX_BYTES / 2,
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("truncated");
  });

  it("rejects names beyond the 4096-character ceiling as a format error", async () => {
    const payload = tocPayload({
      entries: [{ name: `${"n".repeat(4097)}`, content: Buffer.from("x") }],
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("format");
  });

  it("never admits an empty TOC", async () => {
    const result = parseNuitkaToc(emptyTocPayload(), {
      tocSize: 0,
      bodySize: 0,
      debugPrefix: false,
      headerByteLength: 16,
    });

    expect(result.status).toBe("format");
  });

  it("enforces the 256 MiB fixed ceiling regardless of payload size", async () => {
    const payload = tocPayload({
      entries: [file("a", "x")],
      tocSizeOverride: NUITKA_TOC_MAX_BYTES + 1,
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("limit");
    if (result.status !== "limit") return;
    expect(result.canIncrease).toBe(false);
  });

  it("reports compression ambiguity instead of defaulting to none (11)", async () => {
    // The member content is itself a zstd frame, so the uncompressed body
    // both satisfies sum(size) == body_size and starts with a legal zstd
    // frame head: no unique compression reading exists.
    const frame = zstdCompressSync(Buffer.from("inner"));
    const payload = tocPayload({
      entries: [{ name: "a", content: frame }],
      compression: "none",
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("unsupported");
    if (result.status !== "unsupported") return;
    expect(result.candidates).toEqual(["none", "zstd"]);
  });

  // Reject a TOC that both entry variants
  // can exhaust. With fixed fields preceding the NUL-terminated name,
  // one variant's size high bytes land on the other variant's name head,
  // so a byte stream both variants fully parse is structurally
  // unreachable; uniqueness is asserted via the accepted-variant cases
  // above (a misaligned variant cannot also exhaust the same TOC).
  it("accepts only one entry variant for the default-build TOC", async () => {
    const payload = tocPayload({
      entries: [file("a", "x"), file("b", "yy")],
    });

    const result = parseNuitkaToc(payload, headerFacts(payload));

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    // The default build is a 12-byte layout without CRC fields; the
    // parser must not report the 16-byte reading alongside it.
    expect(result.entryLayout).toBe("toc-without-crc32");
  });

  it("charges every rejected record walk to the shared read budget", () => {
    // A TOC head whose body is a run of 20-byte records without LAST: the
    // walk reads to the declared TOC end before rejecting. The shared
    // allowance must stop it, not the fixed size ceiling.
    const tocBytes = 16_000;
    const record = Buffer.alloc(20);
    record.writeBigUInt64LE(1n, 4);
    record.fill(0x01, 12, 19);
    const records = Buffer.alloc(tocBytes);
    for (let at = 0; at < tocBytes; at += record.length)
      record.copy(records, at);
    const header = Buffer.alloc(16);
    header.writeBigUInt64LE(BigInt(tocBytes), 0);
    const payload = Buffer.concat([header, records]);
    const budget = { remainingBytes: 256 };

    const result = parseNuitkaToc(payload, headerFacts(payload), {
      readBudget: budget,
    });

    expect(result.status).toBe("budget");
    if (result.status !== "budget") return;
    expect(result.budget).toBe("candidate_walk");
    expect(budget.remainingBytes).toBe(0);
  });
});
