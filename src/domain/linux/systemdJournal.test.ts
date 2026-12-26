import { describe, expect, it } from "vitest";
import {
  createJournalDecoder,
  hasSystemdJournalHeader,
  JOURNAL_INLINE_OBJECT_LIMIT,
} from "./systemdJournal.js";

const MAGIC = Buffer.from("LPKSHHRH", "ascii");
const HEADER_SIZE = 208;

const makeJournalHeader = (
  overrides: {
    readonly compatibleFlags?: number;
    readonly incompatibleFlags?: number;
    readonly state?: number;
    readonly headerSize?: bigint;
    readonly arenaSize?: bigint;
    readonly tailObjectOffset?: bigint;
    readonly nObjects?: bigint;
  } = {},
): Buffer => {
  const buf = Buffer.alloc(HEADER_SIZE);
  MAGIC.copy(buf, 0);
  buf.writeUInt32LE(overrides.compatibleFlags ?? 0, 8);
  buf.writeUInt32LE(overrides.incompatibleFlags ?? 0, 12);
  buf[16] = overrides.state ?? 1;
  buf.writeBigUInt64LE(overrides.headerSize ?? BigInt(HEADER_SIZE), 88);
  buf.writeBigUInt64LE(overrides.arenaSize ?? 0n, 96);
  buf.writeBigUInt64LE(overrides.tailObjectOffset ?? 0n, 136);
  buf.writeBigUInt64LE(overrides.nObjects ?? 0n, 144);
  return buf;
};

const makeObject = (type: number, payloadBytes: number): Buffer => {
  const total = 16 + payloadBytes;
  const aligned = (total + 7) & ~7;
  const buf = Buffer.alloc(aligned);
  buf[0] = type;
  buf[1] = 0;
  buf.writeBigUInt64LE(BigInt(total), 8);
  return buf;
};

const decodeAll = (bytes: Buffer, objectHeaderStart = 0, chunkSize = 64) => {
  const created = createJournalDecoder(bytes.length, objectHeaderStart);
  if (!created.ok) throw new Error(created.error.message);
  const decoder = created.value;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const step = decoder.write(bytes.subarray(offset, offset + chunkSize));
    if (!step.ok) return step;
  }
  return decoder.finish();
};

describe("hasSystemdJournalHeader", () => {
  it("recognizes the 8-byte LPKSHHRH signature or a whole file cut inside it and rejects mismatched prefixes", () => {
    const header = makeJournalHeader();
    expect(hasSystemdJournalHeader(MAGIC, MAGIC.length)).toBe(true);
    expect(hasSystemdJournalHeader(header, header.length)).toBe(true);
    expect(hasSystemdJournalHeader(MAGIC.subarray(0, 7), 7)).toBe(true);
    expect(hasSystemdJournalHeader(MAGIC.subarray(0, 7), HEADER_SIZE)).toBe(
      false,
    );
    expect(hasSystemdJournalHeader(Buffer.alloc(0), 0)).toBe(false);
    expect(hasSystemdJournalHeader(Buffer.from("LPKX", "latin1"), 4)).toBe(
      false,
    );
    expect(hasSystemdJournalHeader(Buffer.from("NOTJRNAL", "ascii"), 8)).toBe(
      false,
    );
  });
});

describe("createJournalDecoder", () => {
  it("rejects negative or non-integer file size and object header start", () => {
    expect(createJournalDecoder(-1).ok).toBe(false);
    expect(createJournalDecoder(100, -1).ok).toBe(false);
    expect(createJournalDecoder(1.5).ok).toBe(false);
    expect(createJournalDecoder(Number.MAX_SAFE_INTEGER + 1).ok).toBe(false);
  });

  it("rejects input without a valid journal signature", () => {
    const result = decodeAll(Buffer.alloc(HEADER_SIZE, 0x41));
    expect(result.ok).toBe(false);
  });

  it("reports header bytes beyond the modeled journal header as uninterpreted", () => {
    const header = Buffer.alloc(280, 0);
    makeJournalHeader({ headerSize: 280n }).copy(header);
    header.writeBigUInt64LE(0x123456789abcdefn, 272);
    const result = decodeAll(header);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.metadata.header.header_size).toBe(280);
    expect(result.value.metadata.header.unread_fields).toEqual([]);
    expect(result.value.limitations).toContain(
      "the header declares 280 bytes; 8 byte(s) after the modeled 272-byte header were not interpreted",
    );
  });

  it("reports a file shorter than the 208-byte header with its byte extent", () => {
    for (const available of [8, 40, 207]) {
      const bytes = Buffer.alloc(available);
      MAGIC.copy(bytes, 0);
      const result = decodeAll(bytes);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatchObject({
        kind: "truncated",
        extent: { availableBytes: available, requiredBytes: HEADER_SIZE },
      });
    }
  });

  it("keeps short input without a journal signature malformed", () => {
    expect(decodeAll(Buffer.alloc(40))).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  });

  it("reports the bytes the decoder received when the journal header stream ends early", () => {
    const decoder = createJournalDecoder(HEADER_SIZE);
    if (!decoder.ok) throw new Error(decoder.error.message);
    const bytes = Buffer.alloc(40);
    MAGIC.copy(bytes, 0);
    expect(decoder.value.write(bytes).ok).toBe(true);
    expect(decoder.value.finish()).toMatchObject({
      ok: false,
      error: {
        kind: "truncated",
        extent: { availableBytes: bytes.length, requiredBytes: HEADER_SIZE },
      },
    });
  });

  it("parses header facts and distinguishes boot_id from tail_entry_boot_id via compatible flags", () => {
    const legacy = decodeAll(makeJournalHeader({ compatibleFlags: 0 }));
    if (!legacy.ok) throw new Error(legacy.error.message);
    expect(legacy.value.metadata.kind).toBe("systemd-journal");
    expect(legacy.value.metadata.header.state).toBe("online");
    expect(legacy.value.metadata.header.boot_id).not.toBeNull();
    expect(legacy.value.metadata.header.tail_entry_boot_id).toBeNull();

    const withTailBoot = decodeAll(makeJournalHeader({ compatibleFlags: 2 }));
    if (!withTailBoot.ok) throw new Error(withTailBoot.error.message);
    expect(withTailBoot.value.metadata.header.boot_id).toBeNull();
    expect(
      withTailBoot.value.metadata.header.tail_entry_boot_id,
    ).not.toBeNull();
  });

  it("inventories valid and unknown-type objects streamed across small chunks", () => {
    const dataObj = makeObject(1, 8); // DATA
    const unknownObj = makeObject(99, 4);
    const arenaSize = BigInt(dataObj.length + unknownObj.length);
    const header = makeJournalHeader({
      arenaSize,
      tailObjectOffset: BigInt(HEADER_SIZE + dataObj.length),
      nObjects: 2n,
    });
    const file = Buffer.concat([header, dataObj, unknownObj]);

    const result = decodeAll(file, 0, 17);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.metadata.object_count).toBe(2);
    expect(result.value.metadata.valid_object_count).toBe(2);
    expect(result.value.metadata.unknown_type_object_count).toBe(1);
    expect(result.value.metadata.truncated_object_count).toBe(0);
    expect(result.value.metadata.trailing_bytes).toBe(0);
  });

  it("bounds retained object headers to JOURNAL_INLINE_OBJECT_LIMIT and supports windowing", () => {
    const count = JOURNAL_INLINE_OBJECT_LIMIT + 5;
    const objects = Array.from({ length: count }, () => makeObject(1, 8));
    const arenaSize = BigInt(objects.reduce((sum, b) => sum + b.length, 0));
    const tailObjectOffset = BigInt(
      HEADER_SIZE + objects.slice(0, -1).reduce((sum, b) => sum + b.length, 0),
    );
    const file = Buffer.concat([
      makeJournalHeader({
        arenaSize,
        tailObjectOffset,
        nObjects: BigInt(count),
      }),
      ...objects,
    ]);

    const firstPage = decodeAll(file, 0);
    if (!firstPage.ok) throw new Error(firstPage.error.message);
    expect(firstPage.value.metadata.object_count).toBe(count);
    expect(firstPage.value.metadata.object_headers).toHaveLength(
      JOURNAL_INLINE_OBJECT_LIMIT,
    );
    expect(firstPage.value.metadata.omitted_object_headers).toBe(5);

    const secondPage = decodeAll(file, JOURNAL_INLINE_OBJECT_LIMIT);
    if (!secondPage.ok) throw new Error(secondPage.error.message);
    expect(secondPage.value.metadata.object_headers).toHaveLength(5);
  });

  it("clamps uint64 fields beyond Number.MAX_SAFE_INTEGER and records a limitation", () => {
    const header = makeJournalHeader({
      nObjects: BigInt(Number.MAX_SAFE_INTEGER) + 100n,
    });
    const result = decodeAll(header);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.metadata.header.n_objects).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(
      result.value.limitations.some((line) => line.includes("n_objects")),
    ).toBe(true);
  });

  it("reports an unreached tail object located right at the end of an aligned object or header", () => {
    const firstObj = makeObject(1, 8);
    const tailOffset = BigInt(HEADER_SIZE + firstObj.length);
    const truncatedBeforeTail = Buffer.concat([
      makeJournalHeader({
        arenaSize: BigInt(firstObj.length + 24),
        tailObjectOffset: tailOffset,
        nObjects: 2n,
      }),
      firstObj,
    ]);
    const twoObjResult = decodeAll(truncatedBeforeTail);
    if (!twoObjResult.ok) throw new Error(twoObjResult.error.message);
    expect(twoObjResult.value.limitations).toContain(
      `the header declares a tail object at ${tailOffset.toString()} that the walked chain never reached; the object area is not complete`,
    );

    const partialTail = Buffer.alloc(16);
    partialTail[0] = 1;
    partialTail.writeBigUInt64LE(40n, 8);
    const truncatedMidTail = Buffer.concat([
      makeJournalHeader({
        arenaSize: BigInt(firstObj.length + 40),
        tailObjectOffset: tailOffset,
        nObjects: 2n,
      }),
      firstObj,
      partialTail,
    ]);
    const midTailResult = decodeAll(truncatedMidTail);
    if (!midTailResult.ok) throw new Error(midTailResult.error.message);
    expect(midTailResult.value.limitations).toContain(
      `the header declares a tail object at ${tailOffset.toString()} that the walked chain never reached; the object area is not complete`,
    );

    const headerOnly = makeJournalHeader({
      arenaSize: 24n,
      tailObjectOffset: BigInt(HEADER_SIZE),
      nObjects: 1n,
    });
    const oneObjResult = decodeAll(headerOnly);
    if (!oneObjResult.ok) throw new Error(oneObjResult.error.message);
    expect(oneObjResult.value.limitations).toContain(
      `the header declares a tail object at ${String(HEADER_SIZE)} that the walked chain never reached; the object area is not complete`,
    );
  });

  it.each([0, 1, 15])(
    "reports %i of 16 bytes for the first declared object header across chunks",
    (available) => {
      const header = makeJournalHeader({ arenaSize: 16n, nObjects: 1n });
      const result = decodeAll(
        Buffer.concat([header, Buffer.alloc(available)]),
        0,
        3,
      );
      if (!result.ok) throw new Error(result.error.message);
      expect(result.value.limitations).toContain(
        `the object chain ends before the next 16-byte object header at byte offset ${String(HEADER_SIZE)}: ${String(available)} of 16 bytes are present`,
      );
    },
  );

  it("does not emit a clamped MAX_SAFE_INTEGER tail-object limitation when tail_object_offset overflows 2^53-1", () => {
    const header = makeJournalHeader({
      tailObjectOffset: 1n << 60n,
      nObjects: 1n,
    });
    const result = decodeAll(header);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.metadata.header.tail_object_offset).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(result.value.metadata.header.overflowed_fields).toContain(
      "tail_object_offset",
    );
    expect(
      result.value.limitations.some((line) =>
        line.includes("the header declares a tail object at"),
      ),
    ).toBe(false);
  });

  it("formats bit-31 unknown incompatible flags as unsigned hex", () => {
    const header = makeJournalHeader({ incompatibleFlags: 0x8000_0000 });
    const result = decodeAll(header);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("unsupported");
    expect(result.error.message).toContain("0x80000000");
    expect(result.error.message).not.toContain("0x-");
  });
});
