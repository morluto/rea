import { zipArchive } from "../desktop/zipArchive.fixture.js";
import { isParseLimit } from "../parseFailureAnalysisError.js";
import { describe, expect, it } from "vitest";
import { zip64Tail } from "../../../tests/fixtures/apkSignature/zip64Tail.js";

import {
  APK_BLOCK_ID,
  locateApkSigningBlockFromReader,
  parseZipTailFromReader,
  type ZipTail,
} from "./apkSigningBlock.js";
import { bufferByteSource } from "../byteSource.js";

const parseZipTail = async (bytes: Uint8Array) => {
  const result = await parseZipTailFromReader(bufferByteSource(bytes, 4));
  return result.ok ? { ok: true as const, value: result.value.tail } : result;
};

const locateApkSigningBlock = (bytes: Uint8Array, tail: ZipTail) =>
  locateApkSigningBlockFromReader(bufferByteSource(bytes, 4), tail);

class Bytes {
  readonly b: number[] = [];
  u16(v: number): this {
    this.b.push(v & 0xff, (v >> 8) & 0xff);
    return this;
  }
  u32(v: number): this {
    this.b.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }
  u64(v: number): this {
    const bytes = Buffer.alloc(BigUint64Array.BYTES_PER_ELEMENT);
    bytes.writeBigUInt64LE(BigInt(v));
    this.b.push(...bytes);
    return this;
  }
  raw(bytes: readonly number[]): this {
    this.b.push(...bytes);
    return this;
  }
  ascii(text: string): this {
    for (const c of text) this.b.push(c.charCodeAt(0));
    return this;
  }
}

const apkWithBlock = (
  pairs: readonly { id: number; value: readonly number[] }[],
  withMagic = true,
): Uint8Array => {
  const entries = new Bytes().raw([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const pairBytes = new Bytes();
  for (const p of pairs)
    pairBytes
      .u64(4 + p.value.length)
      .u32(p.id)
      .raw(p.value);
  const magic = withMagic ? "APK Sig Block 42" : "NOT the block!!!";
  const trailingSizeBytes = BigUint64Array.BYTES_PER_ELEMENT;
  const sizeOfBlock = pairBytes.b.length + trailingSizeBytes + magic.length;
  const block = new Bytes()
    .u64(sizeOfBlock)
    .raw(pairBytes.b)
    .u64(sizeOfBlock)
    .ascii(magic);
  const cdOffset = entries.b.length + block.b.length;
  const cd = new Bytes().raw([0xca, 0xfe, 0xca, 0xfe]);
  const eocd = new Bytes()
    .u32(0x06054b50)
    .u16(0)
    .u16(0)
    .u16(1)
    .u16(1)
    .u32(cd.b.length)
    .u32(cdOffset)
    .u16(0);
  return Uint8Array.from([...entries.b, ...block.b, ...cd.b, ...eocd.b]);
};

describe("APK signing block locator", () => {
  it.each([1, 22, 23, 0xffffffff])(
    "refuses a directory extent overlapping or extending beyond the EOCD by %s bytes",
    async (extra) => {
      const bytes = apkWithBlock([]);
      const eocd = bytes.length - 22;
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      dv.setUint32(
        eocd + 12,
        extra === 0xffffffff ? extra - 1 : 4 + extra,
        true,
      );
      expect(await parseZipTail(bytes)).toMatchObject({
        ok: false,
        error: { kind: "malformed-zip" },
      });
    },
  );
  it("parses the ZIP tail to the central-directory offset", async () => {
    const tail = await parseZipTail(
      apkWithBlock([{ id: APK_BLOCK_ID.signatureV2, value: [1, 2, 3, 4] }]),
    );
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    expect(tail.value.centralDirectoryOffset).toBe(10 + 48);
    expect(tail.value.totalEntries).toBe(1);
  });

  it("locates the signing block and frames its id-value pairs", async () => {
    const bytes = apkWithBlock([
      { id: APK_BLOCK_ID.signatureV2, value: [0xaa, 0xbb, 0xcc, 0xdd] },
      { id: APK_BLOCK_ID.signatureV3, value: [0x11, 0x22] },
    ]);
    const tail = await parseZipTail(bytes);
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    const block = await locateApkSigningBlock(bytes, tail.value);
    expect(block.ok).toBe(true);
    if (!block.ok || block.value === null)
      throw new Error("Expected an APK signing block");
    expect(block.value.pairs.map((p) => p.id)).toEqual([
      APK_BLOCK_ID.signatureV2,
      APK_BLOCK_ID.signatureV3,
    ]);
    expect([...block.value.pairs[0]!.value]).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);
  });

  it("names the enforced limit for a physically framed extra pair", async () => {
    const bytes = apkWithBlock(
      Array.from({ length: 4097 }, () => ({ id: 0xffffffff, value: [] })),
    );
    const tail = await parseZipTail(bytes);
    if (!tail.ok) throw new Error("Expected a framed ZIP tail");
    const result = await locateApkSigningBlock(bytes, tail.value);
    if (result.ok) throw new Error("Expected a signing-block pair refusal");
    expect(isParseLimit(result.error, "apk-signing-block")).toBe(true);
    expect(result.error).toMatchObject({
      failure: {
        limit: { name: "max_signing_block_pairs", maximum: 4096 },
      },
    });
    const raised = await locateApkSigningBlockFromReader(
      bufferByteSource(bytes, 4),
      tail.value,
      4097,
    );
    expect(raised.ok).toBe(true);
    if (raised.ok) expect(raised.value?.pairs).toHaveLength(4097);
    const tightened = await locateApkSigningBlockFromReader(
      bufferByteSource(bytes, 4),
      tail.value,
      1,
    );
    expect(tightened).toMatchObject({
      ok: false,
      error: {
        kind: "limit",
        failure: {
          limit: { name: "max_signing_block_pairs", maximum: 1 },
        },
      },
    });
  });

  it("returns null when no block magic precedes the central directory", async () => {
    const bytes = apkWithBlock(
      [{ id: APK_BLOCK_ID.signatureV2, value: [1, 2, 3, 4] }],
      false,
    );
    const tail = await parseZipTail(bytes);
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    const block = await locateApkSigningBlock(bytes, tail.value);
    expect(block.ok).toBe(true);
    if (!block.ok) return;
    expect(block.value).toBeNull();
  });

  it("refuses a buffer with no end-of-central-directory record", async () => {
    const result = await parseZipTail(
      Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("not-a-zip");
  });

  it.each([
    [40, "data", 0, 40, 45],
    [60, "directory", 45, 15, 46],
  ] as const)(
    "locates an incomplete ZIP record at a %i-byte cut",
    async (length, field, offset, availableBytes, requiredBytes) => {
      const bytes = zipArchive([
        { name: "demo.py", data: "abcdefgh", method: 0 },
      ]);
      expect(await parseZipTail(bytes.subarray(0, length))).toMatchObject({
        ok: false,
        error: {
          failure: {
            kind: "truncated",
            format: "zip",
            field,
            offset,
            extent: { availableBytes, requiredBytes },
          },
        },
      });
    },
  );

  it("keeps a missing directory malformed at an exact entry boundary", async () => {
    const bytes = zipArchive([
      { name: "demo.py", data: "abcdefgh", method: 0 },
    ]);
    expect(await parseZipTail(bytes.subarray(0, 45))).toMatchObject({
      ok: false,
      error: { kind: "malformed-zip", offset: 45 },
    });
  });

  it("keeps the missing-directory diagnosis when the data descriptor is unresolved", async () => {
    const bytes = zipArchive([
      { name: "demo.py", data: "abcdefgh", method: 0, flags: 8 },
    ]);
    bytes.fill(0, 14, 26);
    expect(await parseZipTail(bytes.subarray(0, 45))).toMatchObject({
      ok: false,
      error: { kind: "malformed-zip", offset: 45 },
    });
  });

  it("does not read outside the ZIP tail window to refine a missing-directory error", async () => {
    const bytes = zipArchive([
      { name: "large", data: Buffer.alloc(70000), method: 0 },
    ]).subarray(0, 70000);
    const source = bufferByteSource(bytes, 4);
    const reads: number[] = [];
    const result = await parseZipTailFromReader({
      ...source,
      readRange: (offset, length) => {
        reads.push(offset);
        return source.readRange(offset, length);
      },
    });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "malformed-zip" },
    });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toBeGreaterThan(0);
  });

  it("refuses a block footer smaller than its own 24 bytes", async () => {
    const bytes = apkWithBlock([
      { id: APK_BLOCK_ID.signatureV2, value: [1, 2, 3, 4] },
    ]);
    const tail = await parseZipTail(bytes);
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    const trailingSizeOffset = tail.value.centralDirectoryOffset - 24;
    bytes.set([16, 0, 0, 0, 0, 0, 0, 0], trailingSizeOffset);
    const block = await locateApkSigningBlock(bytes, tail.value);
    expect(block.ok).toBe(false);
    if (block.ok) return;
    expect(block.error).toMatchObject({
      kind: "malformed-block",
      detail: "bad trailing size",
    });
  });

  it("reports a magic-bearing block footer cut before its 24 bytes as truncated", async () => {
    const magic = [..."APK Sig Block 42"].map((character) =>
      character.charCodeAt(0),
    );
    const bytes = Uint8Array.from(
      new Bytes()
        .raw([0, 1, 2, 3])
        .raw(magic)
        .u32(0x06054b50)
        .u16(0)
        .u16(0)
        .u16(0)
        .u16(0)
        .u32(0)
        .u32(20)
        .u16(0).b,
    );
    const tail = await parseZipTail(bytes);
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    expect(tail.value.centralDirectoryOffset).toBe(20);
    const block = await locateApkSigningBlock(bytes, tail.value);
    expect(block.ok).toBe(false);
    if (block.ok) return;
    expect(block.error).toMatchObject({
      failure: {
        kind: "truncated",
        format: "zip",
        offset: 0,
        field: "signing block footer",
        extent: { availableBytes: 20, requiredBytes: 24 },
      },
    });
  });

  it("flags a leading/trailing size mismatch as malformed", async () => {
    const bytes = apkWithBlock([
      { id: APK_BLOCK_ID.signatureV2, value: [1, 2, 3, 4] },
    ]);
    bytes[10] = 0xff;
    const tail = await parseZipTail(bytes);
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    const block = await locateApkSigningBlock(bytes, tail.value);
    expect(block.ok).toBe(false);
    if (block.ok) return;
    expect(block.error.kind).toBe("malformed-block");
  });
});

describe("Zip64 volume declarations", () => {
  it.each([16, 20])(
    "refuses a Zip64 end record naming another volume at field %s",
    async (field) => {
      const { bytes, recordOffset } = await zip64Tail();
      expect((await parseZipTail(bytes)).ok).toBe(true);
      new DataView(bytes.buffer).setUint32(recordOffset + field, 1, true);
      expect(await parseZipTail(bytes)).toMatchObject({
        ok: false,
        error: { kind: "zip64-unsupported" },
      });
    },
  );

  it("accepts deferred classic disk fields but refuses another disk", async () => {
    const { bytes, eocdOffset } = await zip64Tail();
    const view = new DataView(bytes.buffer);
    view.setUint16(eocdOffset + 4, 0xffff, true);
    view.setUint16(eocdOffset + 6, 0xffff, true);
    expect((await parseZipTail(bytes)).ok).toBe(true);
    view.setUint16(eocdOffset + 6, 1, true);
    expect(await parseZipTail(bytes)).toMatchObject({
      ok: false,
      error: { kind: "zip64-unsupported" },
    });
  });
});

describe("Zip64 end-of-central-directory", () => {
  it.each([
    ["locator", 0, 0x07064b51, "eocd", 0, "missing Zip64 EOCD locator"],
    [
      "locator",
      4,
      1,
      "locator",
      4,
      "Zip64 EOCD disk is outside the declared disk count",
    ],
    ["locator", 16, 0, "locator", 16, "Zip64 locator declares zero disks"],
    ["record", 0, 0x06064b51, "record", 0, "invalid Zip64 EOCD signature"],
    ["record", 4, 43, "record", 4, "invalid Zip64 EOCD record size"],
    ["record", 4, 45, "record", 4, "invalid Zip64 EOCD record size"],
    ["record", 8, 0x80000000, "record", 4, "invalid Zip64 EOCD record size"],
    ["record", 24, 0, "record", 24, "single-disk Zip64 entry counts disagree"],
  ] as const)(
    "locates damage in the Zip64 %s at field %i set to %i",
    async (part, field, value, reported, offset, detail) => {
      const { bytes, ...fixture } = await zip64Tail();
      new DataView(bytes.buffer).setUint32(
        fixture[`${part}Offset`] + field,
        value,
        true,
      );
      expect(await parseZipTail(bytes)).toEqual({
        ok: false,
        error: {
          kind: "malformed-zip",
          offset: fixture[`${reported}Offset`] + offset,
          detail,
        },
      });
    },
  );

  it("refuses a Zip64 record that extends beyond its locator", async () => {
    const { bytes, recordOffset, locatorOffset } = await zip64Tail();
    const view = new DataView(bytes.buffer);
    view.setUint32(locatorOffset + 8, recordOffset + 1, true);
    expect(await parseZipTail(bytes)).toEqual({
      ok: false,
      error: {
        kind: "malformed-zip",
        offset: locatorOffset + 8,
        detail: "Zip64 EOCD record extends beyond its locator",
      },
    });
  });

  it.each([
    ["locator", 8, "Zip64 EOCD offset exceeds safe range"],
    ["record", 32, "Zip64 sizes exceed safe range"],
    ["record", 40, "Zip64 sizes exceed safe range"],
    ["record", 48, "Zip64 sizes exceed safe range"],
  ] as const)(
    "refuses a Zip64 %s value beyond the safe range at field %i",
    async (part, field, detail) => {
      const { bytes, ...fixture } = await zip64Tail();
      const view = new DataView(bytes.buffer);
      const tooWide = 1n << 53n;
      view.setBigUint64(fixture[`${part}Offset`] + field, tooWide, true);
      if (field === 32)
        view.setBigUint64(fixture.recordOffset + 24, tooWide, true);
      expect(await parseZipTail(bytes)).toEqual({
        ok: false,
        error: { kind: "zip64-unsupported", detail },
      });
    },
  );

  it("allows a Zip64 extensible sector that fits before the locator", async () => {
    const { bytes, recordOffset, locatorOffset } = await zip64Tail();
    const extension = Uint8Array.of(0xfe, 0xff, 1, 0, 0, 0, 0);
    const extended = new Uint8Array(bytes.length + extension.length);
    extended.set(bytes.subarray(0, locatorOffset));
    extended.set(extension, locatorOffset);
    extended.set(
      bytes.subarray(locatorOffset),
      locatorOffset + extension.length,
    );
    new DataView(extended.buffer).setBigUint64(
      recordOffset + 4,
      BigInt(44 + extension.length),
      true,
    );
    expect((await parseZipTail(extended)).ok).toBe(true);
  });

  it("follows a Zip64 EOCD locator to the central-directory offset", async () => {
    const body = new Bytes().raw(Array.from({ length: 40 }, () => 0));
    const cdOffset = body.b.length;
    const cd = new Bytes().raw([0xca, 0xfe, 0xca, 0xfe]);
    const recordOffset = cdOffset + cd.b.length;
    const record = new Bytes()
      .u32(0x06064b50)
      .u64(44)
      .u16(45)
      .u16(45)
      .u32(0)
      .u32(0)
      .u64(1)
      .u64(1)
      .u64(cd.b.length)
      .u64(cdOffset);
    const locator = new Bytes().u32(0x07064b50).u32(0).u64(recordOffset).u32(1);
    const eocd = new Bytes()
      .u32(0x06054b50)
      .u16(0)
      .u16(0)
      .u16(0xffff)
      .u16(0xffff)
      .u32(0xffffffff)
      .u32(0xffffffff)
      .u16(0);
    const tail = await parseZipTail(
      Uint8Array.from([
        ...body.b,
        ...cd.b,
        ...record.b,
        ...locator.b,
        ...eocd.b,
      ]),
    );
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    expect(tail.value.centralDirectoryOffset).toBe(cdOffset);
    expect(tail.value.centralDirectorySize).toBe(cd.b.length);
    expect(tail.value.totalEntries).toBe(1);
  });

  it.each([70_000, 0x1_0000_0001])(
    "keeps the Zip64 entry count %i when only the 16-bit count saturates",
    async (entries) => {
      const body = new Bytes().raw(Array.from({ length: 40 }, () => 0));
      const cdOffset = body.b.length;
      const cd = new Bytes().raw([0xca, 0xfe, 0xca, 0xfe]);
      const recordOffset = cdOffset + cd.b.length;
      const record = new Bytes()
        .u32(0x06064b50)
        .u64(44)
        .u16(45)
        .u16(45)
        .u32(0)
        .u32(0)
        .u64(entries)
        .u64(entries)
        .u64(cd.b.length)
        .u64(cdOffset);
      const locator = new Bytes()
        .u32(0x07064b50)
        .u32(0)
        .u64(recordOffset)
        .u32(1);
      const eocd = new Bytes()
        .u32(0x06054b50)
        .u16(0)
        .u16(0)
        .u16(0xffff)
        .u16(0xffff)
        .u32(cd.b.length)
        .u32(cdOffset)
        .u16(0);
      const tail = await parseZipTail(
        Uint8Array.from([
          ...body.b,
          ...cd.b,
          ...record.b,
          ...locator.b,
          ...eocd.b,
        ]),
      );
      expect(tail.ok).toBe(true);
      if (!tail.ok) return;
      expect(tail.value.totalEntries).toBe(entries);
      expect(tail.value.classicEntryCount).toBe(0xffff);
    },
  );

  it("keeps exactly 65,535 entries when no Zip64 record exists", async () => {
    const cd = new Bytes().raw([0xca, 0xfe, 0xca, 0xfe]);
    const eocd = new Bytes()
      .u32(0x06054b50)
      .u16(0)
      .u16(0)
      .u16(0xffff)
      .u16(0xffff)
      .u32(cd.b.length)
      .u32(0)
      .u16(0);
    const tail = await parseZipTail(Uint8Array.from([...cd.b, ...eocd.b]));
    expect(tail.ok).toBe(true);
    if (!tail.ok) return;
    expect(tail.value.totalEntries).toBe(0xffff);
  });
});

describe("EOCD that cannot describe the archive", () => {
  it("refuses a fake empty EOCD planted in the real EOCD's comment", async () => {
    const real = apkWithBlock([
      { id: APK_BLOCK_ID.signatureV2, value: [1, 2, 3, 4] },
    ]);
    real.set([0x50, 0x4b, 0x03, 0x04], 0);
    const fake = new Bytes()
      .u32(0x06054b50)
      .u16(0)
      .u16(0)
      .u16(0)
      .u16(0)
      .u32(0)
      .u32(0)
      .u16(0);
    real[real.length - 2] = fake.b.length;
    const bytes = Uint8Array.from([...real, ...fake.b]);
    const tail = await parseZipTail(bytes);
    expect(tail.ok).toBe(false);
    if (tail.ok) return;
    expect(tail.error.kind).toBe("malformed-zip");
  });

  it("refuses an archive whose comment holds a second, non-empty EOCD", async () => {
    const real = apkWithBlock([
      { id: APK_BLOCK_ID.signatureV2, value: [1, 2, 3, 4] },
    ]);
    const fake = new Bytes()
      .u32(0x06054b50)
      .u16(0)
      .u16(0)
      .u16(1)
      .u16(1)
      .u32(4)
      .u32(0)
      .u16(0);
    real[real.length - 2] = fake.b.length;
    const tail = await parseZipTail(Uint8Array.from([...real, ...fake.b]));
    expect(tail.ok).toBe(false);
    if (tail.ok) return;
    expect(tail.error.kind).toBe("malformed-zip");
  });
});

describe("classic ZIP disk declarations", () => {
  it.each([
    [1, 0],
    [0, 1],
    [1, 1],
  ])(
    "refuses disk %s and directory disk %s before selecting a local span",
    async (disk, directoryDisk) => {
      const bytes = apkWithBlock([]);
      const eocd = bytes.length - 22;
      const view = new DataView(bytes.buffer);
      view.setUint16(eocd + 4, disk, true);
      view.setUint16(eocd + 6, directoryDisk, true);
      expect(await parseZipTail(bytes)).toMatchObject({
        ok: false,
        error: { kind: "multi-disk-unsupported" },
      });
    },
  );

  it.each([0, 2])(
    "refuses a single-disk record declaring %s of its one entry",
    async (entriesOnDisk) => {
      const bytes = apkWithBlock([]);
      const eocd = bytes.length - 22;
      new DataView(bytes.buffer).setUint16(eocd + 8, entriesOnDisk, true);
      expect(await parseZipTail(bytes)).toMatchObject({
        ok: false,
        error: { kind: "malformed-zip", offset: eocd + 8 },
      });
    },
  );

  it("checks disk ownership in the count-saturated classic fallback", async () => {
    const bytes = apkWithBlock([]);
    const eocd = bytes.length - 22;
    const view = new DataView(bytes.buffer);
    view.setUint16(eocd + 4, 1, true);
    view.setUint16(eocd + 8, 0xffff, true);
    view.setUint16(eocd + 10, 0xffff, true);
    expect(await parseZipTail(bytes)).toMatchObject({
      ok: false,
      error: { kind: "multi-disk-unsupported" },
    });
  });

  it("checks per-disk counts in the count-saturated classic fallback", async () => {
    const bytes = apkWithBlock([]);
    const eocd = bytes.length - 22;
    const view = new DataView(bytes.buffer);
    view.setUint16(eocd + 8, 0xfffe, true);
    view.setUint16(eocd + 10, 0xffff, true);
    expect(await parseZipTail(bytes)).toMatchObject({
      ok: false,
      error: { kind: "malformed-zip", offset: eocd + 8 },
    });
  });
});
