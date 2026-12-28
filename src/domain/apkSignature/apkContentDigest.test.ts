import {
  u16,
  u32,
  u64,
} from "../../../tests/fixtures/apkSignature/integers.js";
import { nodeSha2Hash } from "../../kernel/nodeSha2Hash.js";

import { describe, expect, it } from "vitest";

import {
  computeApkContentDigest,
  computeApkContentDigestStreaming,
} from "./apkContentDigest.js";
import { parseZipTailFromReader } from "./apkSigningBlock.js";
import { bufferByteSource } from "../byteSource.js";

const eocd = (cdSize: number, cdOffset: number): number[] => [
  ...u32(0x06054b50),
  ...u16(0),
  ...u16(0),
  ...u16(1),
  ...u16(1),
  ...u32(cdSize),
  ...u32(cdOffset),
  ...u16(0),
];

const ENTRIES = Uint8Array.from(
  { length: 1024 * 1024 + 512 * 1024 },
  (_, i) => (i * 31 + 7) & 0xff,
);
const CD = [0x50, 0x4b, 0x01, 0x02, 1, 2, 3, 4, 5, 6];

/** A signing block holding one opaque pair (contents must not affect the digest). */
const signingBlock = (payload: readonly number[]): number[] => {
  const pair = [...u64(4 + payload.length), ...u32(0x7109871a), ...payload];
  const size = pair.length + 8 + 16;
  return [
    ...u64(size),
    ...pair,
    ...u64(size),
    ...[..."APK Sig Block 42"].map((c) => c.charCodeAt(0)),
  ];
};

const withBlock = (payload: readonly number[] = [9, 9, 9, 9]): Uint8Array => {
  const block = signingBlock(payload);
  const cdOffset = ENTRIES.length + block.length;
  const out = new Uint8Array(cdOffset + CD.length + 22);
  out.set(ENTRIES, 0);
  out.set(block, ENTRIES.length);
  out.set(CD, cdOffset);
  out.set(eocd(CD.length, cdOffset), cdOffset + CD.length);
  return out;
};

const withoutBlock = (): Uint8Array => {
  const cdOffset = ENTRIES.length;
  const out = new Uint8Array(cdOffset + CD.length + 22);
  out.set(ENTRIES, 0);
  out.set(CD, cdOffset);
  out.set(eocd(CD.length, cdOffset), cdOffset + CD.length);
  return out;
};

const digestOf = async (
  bytes: Uint8Array,
  blockStart: number,
  algorithm: "sha256" | "sha512" = "sha256",
): Promise<Uint8Array | null> => {
  const tail = await parseZipTailFromReader(bufferByteSource(bytes, 4));
  if (!tail.ok) throw new Error("bad fixture");
  return computeApkContentDigest(
    bytes,
    { tail: tail.value.tail, blockStart, algorithm },
    nodeSha2Hash,
  );
};

describe("computeApkContentDigest", () => {
  it("equals the digest of the same APK with the signing block removed", async () => {
    for (const algorithm of ["sha256", "sha512"] as const) {
      const signed = await digestOf(withBlock(), ENTRIES.length, algorithm);
      const stripped = await digestOf(
        withoutBlock(),
        ENTRIES.length,
        algorithm,
      );
      expect(signed).not.toBeNull();
      expect(signed).toEqual(stripped);
    }
  });

  it("ignores the signing block's own contents", async () => {
    const first = await digestOf(withBlock([1, 2, 3, 4]), ENTRIES.length);
    const second = await digestOf(withBlock([5, 6, 7, 8]), ENTRIES.length);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first).toEqual(second);
  });

  it("changes when a ZIP entry byte changes", async () => {
    const tampered = withBlock();
    tampered[1234] = (tampered[1234] ?? 0) ^ 0xff;
    const changed = await digestOf(tampered, ENTRIES.length);
    const original = await digestOf(withBlock(), ENTRIES.length);
    expect(changed).not.toBeNull();
    expect(original).not.toBeNull();
    expect(changed).not.toEqual(original);
  });

  it("matches for a Node Buffer at a non-zero byteOffset and never mutates its input", async () => {
    const plain = withBlock();
    const pooled = Buffer.alloc(plain.length + 64);
    const view = pooled.subarray(64);
    view.set(plain);
    const before = Buffer.from(view);
    expect(await digestOf(view, ENTRIES.length)).toEqual(
      await digestOf(withoutBlock(), ENTRIES.length),
    );
    expect(Buffer.from(view).equals(before)).toBe(true);
  });

  it("reports not-computed for a layout with a gap before the EOCD", async () => {
    const bytes = withBlock();
    const tail = await parseZipTailFromReader(bufferByteSource(bytes, 4));
    if (!tail.ok) throw new Error("bad fixture");
    const gapped = { ...tail.value.tail, centralDirectorySize: 3 };
    expect(
      computeApkContentDigest(
        bytes,
        { tail: gapped, blockStart: ENTRIES.length, algorithm: "sha256" },
        nodeSha2Hash,
      ),
    ).toBeNull();
  });

  it("reports not-computed when the signing block starts above the 32-bit EOCD offset field", async () => {
    const cd = Uint8Array.of(0x50, 0x4b, 0x01, 0x02, 1, 2, 3, 4, 5, 6);
    const blockStart = 0x1_0000_0000;
    const eocdOffset = blockStart + cd.length;
    const digest = await computeApkContentDigestStreaming(
      {
        size: eocdOffset + 22,
        readRange: async () => new Uint8Array(1),
        centralDirectory: cd,
        eocd: Uint8Array.from(eocd(cd.length, 0)),
      },
      {
        tail: {
          eocdOffset,
          centralDirectoryOffset: blockStart,
          centralDirectorySize: cd.length,
          totalEntries: 1,
          classicEntryCount: 1,
        },
        blockStart,
        algorithm: "sha256",
      },
      nodeSha2Hash,
    );
    expect(digest).toBeNull();
  });

  it("matches computeApkContentDigestStreaming across multiple 1 MiB chunks without buffering the file", async () => {
    const bytes = withBlock();
    const tail = await parseZipTailFromReader(bufferByteSource(bytes, 4));
    if (!tail.ok) throw new Error("bad fixture");
    for (const algorithm of ["sha256", "sha512"] as const) {
      let maxReadLength = 0;
      const streamed = await computeApkContentDigestStreaming(
        {
          size: bytes.length,
          readRange: async (offset, length) => {
            maxReadLength = Math.max(maxReadLength, length);
            return bytes.subarray(offset, offset + length);
          },
        },
        { tail: tail.value.tail, blockStart: ENTRIES.length, algorithm },
        nodeSha2Hash,
      );
      expect(streamed).toEqual(
        await digestOf(bytes, ENTRIES.length, algorithm),
      );
      expect(maxReadLength).toBeLessThanOrEqual(1024 * 1024);
    }
  });
});
