import { gzipSync } from "node:zlib";

import { expect, it } from "vitest";

import { bfltFile } from "./bfltExecutable.fixture.js";
import {
  BFLT_LISTED_RELOCATIONS,
  BFLT_MAX_FILE_BYTES,
  BFLT_MAX_INFLATED_BYTES,
  hasBfltMagic,
  parseBflt,
} from "./bfltExecutable.js";

const TEXT = Buffer.from("0123456789abcdef");
const DATA = Buffer.from("datadata");

const parsed = (
  bytes: Uint8Array,
  maxExpanded?: number,
  maxInflated?: number,
) => {
  const result = parseBflt(bytes, maxExpanded, maxInflated);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const segmentSummary = (bytes: Uint8Array, maxInflated?: number) =>
  parsed(bytes, maxInflated).segments.map((segment) => [
    segment.path,
    segment.fileOffset,
    segment.metadata.image_offset,
    Buffer.from(segment.bytes).toString("latin1"),
  ]);

it("reports rev 4 header facts and segment boundaries", () => {
  const image = parsed(
    bfltFile({
      text: TEXT,
      data: DATA,
      relocations: [0, 0x10],
      flags: 0x03,
      entry: 0x44,
      buildDate: 1_700_000_000,
    }),
  );
  expect(image.complete).toBe(true);
  expect(image.limitations).toEqual([]);
  expect(image.metadata).toMatchObject({
    kind: "bflt",
    revision: 4,
    entry: 0x44,
    data_start: 80,
    data_end: 88,
    bss_end: 104,
    reloc_start: 88,
    reloc_count: 2,
    flag_names: ["ram", "gotpic"],
    unknown_flags: 0,
    build_date_iso: "2023-11-14T22:13:20.000Z",
    compression: "none",
    text_size: 80,
    data_size: 8,
    bss_size: 16,
    relocations: [0, 0x10],
    relocations_truncated: false,
    out_of_range_relocation_count: 0,
  });
  expect(
    image.segments.map((s) => [s.path, s.fileOffset, s.bytes.length]),
  ).toEqual([
    ["text.bin", 0, 80],
    ["data.bin", 80, 8],
    ["relocations.bin", 88, 8],
  ]);
});

it("inflates a GZIP body and serves segments by image offset only", () => {
  const summary = segmentSummary(
    bfltFile({ text: TEXT, data: DATA, relocations: [0x10], flags: 0x05 }),
  );
  expect(summary.slice(1)).toEqual([
    ["data.bin", null, 80, "datadata"],
    ["relocations.bin", null, 88, "\u0000\u0000\u0000\u0010"],
  ]);
  expect(summary[0]?.slice(0, 3)).toEqual(["text.bin", null, 0]);
});

it("keeps GZDATA text at its file offset and inflates data", () => {
  const image = parsed(bfltFile({ text: TEXT, data: DATA, flags: 0x09 }));
  expect(image.metadata).toMatchObject({
    compression: "gzdata",
    inflated_bytes: 8,
  });
  expect(image.segments.map((s) => [s.path, s.fileOffset])).toEqual([
    ["text.bin", 0],
    ["data.bin", null],
  ]);
});

it("reports an over-budget gzip body as a limitation with the stored bytes", () => {
  const bytes = bfltFile({ text: TEXT, data: DATA, flags: 0x05 });
  for (const limit of [16, 0]) {
    const image = parsed(bytes, limit);
    expect(image.complete).toBe(false);
    expect(image.metadata.inflated_bytes).toBeNull();
    expect(image.limitations).toContainEqual(
      expect.stringContaining(
        `${String(limit)}-byte artifact_limits.expanded_bytes budget`,
      ),
    );
    expect(
      image.segments.map((s) => [s.path, s.fileOffset, s.bytes.length]),
    ).toEqual([["compressed-body.gz", 64, bytes.length - 64]]);
  }
});

it("caps in-memory inflation below a larger expanded_bytes allowance and preserves the compressed fallback", () => {
  expect(BFLT_MAX_INFLATED_BYTES).toBe(BFLT_MAX_FILE_BYTES);
  const gzipBytes = bfltFile({ text: TEXT, data: DATA, flags: 0x05 });
  for (const expanded of [undefined, 1024 * 1024]) {
    const image = parsed(gzipBytes, expanded, 16);
    expect(image.complete).toBe(false);
    expect(image.metadata.inflated_bytes).toBeNull();
    expect(image.limitations).toContainEqual(
      expect.stringContaining("fixed 16-byte in-memory inflation ceiling"),
    );
    expect(image.limitations.join("\n")).not.toContain(
      "Raise artifact_limits.expanded_bytes",
    );
    expect(
      image.segments.map((s) => [s.path, s.fileOffset, s.bytes.length]),
    ).toEqual([["compressed-body.gz", 64, gzipBytes.length - 64]]);
  }

  const gzdataBytes = bfltFile({ text: TEXT, data: DATA, flags: 0x09 });
  const gzdataImage = parsed(gzdataBytes, undefined, 4);
  expect(gzdataImage.complete).toBe(false);
  expect(gzdataImage.metadata.inflated_bytes).toBeNull();
  expect(
    gzdataImage.segments.map((s) => [s.path, s.fileOffset, s.bytes.length]),
  ).toEqual([
    ["text.bin", 0, 80],
    ["compressed-body.gz", 80, gzdataBytes.length - 80],
  ]);
});

it("does not inflate or expose compressed-body.gz when gzdata starts inside the header", () => {
  const bytes = bfltFile({ text: TEXT, data: DATA, flags: 0x09 });
  bytes.writeUInt32BE(16, 12);
  const image = parsed(bytes);
  expect(image.complete).toBe(false);
  expect(image.metadata.inflated_bytes).toBeNull();
  expect(image.limitations).toContainEqual(
    expect.stringContaining("inside the 64-byte header"),
  );
  expect(image.segments).toEqual([]);
});

it("accepts rev 2 with its stored-entry caveat", () => {
  const image = parsed(bfltFile({ revision: 2, relocations: [0x40] }));
  expect(image.metadata.revision).toBe(2);
  expect(image.limitations).toEqual([
    expect.stringContaining("Revision 2 loaders"),
  ]);
});

it.each([0, 0x4000])(
  "reads a rev 2 body as stored with extra flags %i",
  (unknownFlags) => {
    const bytes = bfltFile({
      text: TEXT,
      data: DATA,
      revision: 2,
      flags: 0x01,
    });
    bytes.writeUInt32BE(0x0d | unknownFlags, 36);
    const image = parsed(bytes);
    expect(image.complete).toBe(true);
    expect(image.metadata).toMatchObject({
      flag_names: ["ram", "gzip", "gzdata"],
      unknown_flags: unknownFlags,
      compression: "none",
      inflated_bytes: null,
    });
    expect(image.segments.map((s) => [s.path, s.fileOffset])).toEqual([
      ["text.bin", 0],
      ["data.bin", 80],
    ]);
  },
);

it("reports build_date only where the revision 4 header defines it", () => {
  const fields = (revision: number) =>
    parsed(bfltFile({ revision, buildDate: 1_700_000_000 })).metadata;
  expect(fields(2)).toMatchObject({ build_date: null, build_date_iso: null });
  expect(fields(4)).toMatchObject({
    build_date: 1_700_000_000,
    build_date_iso: "2023-11-14T22:13:20.000Z",
  });
});

it("lists rev 2 relocation words as stored without range-checking them", () => {
  const image = parsed(
    bfltFile({ revision: 2, relocations: [0x4000_0004, 0x8000_0000] }),
  );
  expect(image.metadata).toMatchObject({
    relocations: [0x4000_0004, 0x8000_0000],
    out_of_range_relocation_count: null,
  });
  expect(image.limitations.join("\n")).not.toMatch(/end of bss/u);
  expect(image.segments.at(-1)?.path).toBe("relocations.bin");
});

it("refuses a short or unmarked header", () => {
  expect(parseBflt(new Uint8Array(10)).ok).toBe(false);
  expect(parseBflt(new Uint8Array(64)).ok).toBe(false);
  expect(hasBfltMagic(Buffer.from("bFLT"), 64)).toBe(true);
  expect(hasBfltMagic(Buffer.from("bFL"), 3)).toBe(true);
  expect(hasBfltMagic(Buffer.from("bFL"), 64)).toBe(false);
});

it("reports a header cut short after its magic as truncated", () => {
  const result = parseBflt(
    Buffer.concat([Buffer.from("bFLT"), Buffer.alloc(36)]),
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      kind: "truncated",
      message: "bFLT header needs 64 bytes; the file has 40",
      extent: { availableBytes: 40, requiredBytes: 64 },
    },
  });
});

it("surfaces unknown revisions, unknown flags and out-of-range offsets with unknown coverage", () => {
  const image = parsed(
    bfltFile({
      revision: 7,
      flags: 0x8001,
      entry: 0x1000,
      relocations: [0x9999],
    }),
  );
  expect(image.complete).toBe(false);
  expect(image.metadata.unknown_flags).toBe(0x8000);
  expect(image.metadata.out_of_range_relocation_count).toBe(1);
  expect(image.limitations.join("\n")).toMatch(
    /Revision 7[\s\S]*0x8000[\s\S]*entry point 0x1000[\s\S]*1 of 1 relocation/u,
  );
});

it("marks coverage unknown when bss_end precedes data_end", () => {
  const bytes = bfltFile({ text: TEXT, data: DATA, entry: 0x44 });
  bytes.writeUInt32BE(0x57, 20);
  const image = parsed(bytes);
  expect(image.complete).toBe(false);
  expect(image.metadata.bss_size).toBeNull();
  expect(image.limitations).toEqual([
    "bss_end 0x57 precedes data_end 0x58; the bss size is unknown.",
  ]);
});

it("marks coverage unknown when the entry point lies outside the text segment", () => {
  const image = parsed(bfltFile({ text: TEXT, data: DATA, entry: 0x1000 }));
  expect(image.complete).toBe(false);
  expect(image.limitations).toEqual([
    "The entry point 0x1000 lies outside the text segment [0x40, 0x50).",
  ]);
});

it.each([0x01, 0x04, 0x08])(
  "retains gaps before and after the relocation table with invalid header fields and flags %i",
  (flags) => {
    const bytes = bfltFile({
      text: TEXT,
      data: DATA,
      flags,
      relocations: [0],
      relocationGap: Buffer.alloc(3),
      trailingBytes: Buffer.alloc(5),
    });
    const control = parsed(bytes);
    expect(control.limitations).toEqual([
      expect.stringContaining("3 unmapped byte(s) at offset 0x58"),
      expect.stringContaining("5 unmapped byte(s) at offset 0x5f"),
    ]);
    for (const [offset, value] of [
      [8, 0x3f],
      [8, 0x50],
      [20, 0x57],
    ] as const) {
      const changed = Buffer.from(bytes);
      changed.writeUInt32BE(value, offset);
      const result = parsed(changed);
      expect(result.complete).toBe(false);
      expect(result.limitations).toEqual([
        expect.any(String),
        ...control.limitations,
      ]);
      expect(result.segments.map(({ metadata }) => metadata)).toEqual(
        control.segments.map(({ metadata }) => metadata),
      );
    }
  },
);

it("marks coverage unknown while preserving unmapped trailing-byte limitations on unknown revision or flags", () => {
  for (const options of [
    { revision: 5, flags: 0x01, trailingBytes: Buffer.from("tail") },
    { revision: 4, flags: 0x4000, trailingBytes: Buffer.from("tail") },
  ]) {
    const body = bfltFile({
      text: TEXT,
      data: DATA,
      ...options,
    });
    const image = parsed(body);
    expect(image.complete).toBe(false);
    expect(
      image.limitations.some((note) => note.includes("unmapped byte(s)")),
    ).toBe(true);
  }
  const cleanUnknownFlag = parsed(
    bfltFile({ text: TEXT, data: DATA, flags: 0x4000 }),
  );
  expect(cleanUnknownFlag.complete).toBe(false);
  expect(cleanUnknownFlag.limitations).toEqual([
    "Flag bits 0x4000 are not defined by flat.h; they are reported in unknown_flags.",
  ]);
});

it("measures revision 4 relocations from the byte after the header through the end of bss", () => {
  const inBss = parsed(
    bfltFile({
      text: TEXT,
      data: DATA,
      bssBytes: 128,
      relocations: [0, 0x10, 100, 152, 153],
    }),
  );
  expect(inBss.metadata).toMatchObject({
    data_end: 88,
    bss_end: 216,
    relocations: [0, 0x10, 100, 152, 153],
    out_of_range_relocation_count: 1,
  });
  expect(inBss.limitations).toEqual([
    "1 of 5 relocation entries point past the end of bss (offset 0x98 from the byte after the header).",
  ]);

  const fileOffset = parsed(
    bfltFile({ text: TEXT, data: DATA, relocations: [0x40] }),
  );
  expect(fileOffset.metadata.out_of_range_relocation_count).toBe(1);
  expect(fileOffset.limitations).toEqual([
    "1 of 1 relocation entries point past the end of bss (offset 0x28 from the byte after the header).",
  ]);
});

it("lists relocations past the inline budget as truncated and counts them all", () => {
  const relocations = Array.from(
    { length: BFLT_LISTED_RELOCATIONS + 5 },
    (_, index) => index * 4,
  );
  const image = parsed(bfltFile({ text: Buffer.alloc(400), relocations }));
  expect(image.metadata.relocations).toHaveLength(BFLT_LISTED_RELOCATIONS);
  expect(image.metadata.relocations_truncated).toBe(true);
  expect(image.metadata.reloc_count).toBe(relocations.length);
  expect(image.segments.at(-1)?.bytes.length).toBe(relocations.length * 4);
});

it("does not list a relocation table that runs past the file", () => {
  const image = parsed(bfltFile({ relocations: [0], relocCount: 1000 }));
  expect(image.complete).toBe(false);
  expect(image.metadata).toMatchObject({
    relocations: [],
    relocations_truncated: false,
    out_of_range_relocation_count: null,
  });
  expect(image.segments.map((s) => s.path)).toEqual(["text.bin", "data.bin"]);
});

it.each(
  (
    [
      ["erased flash", Buffer.alloc(16, 0xff)],
      ["zero padding", Buffer.alloc(16)],
      ["another gzip member", gzipSync(Buffer.from("second"))],
      ["one byte", Buffer.from([0x1f])],
    ] as const
  ).flatMap(([name, tail]) =>
    [0x05, 0x09].map((flags) => ({ name, tail, flags })),
  ),
)(
  "loads the same image when $name follows a compressed body (flags=$flags)",
  ({ tail, flags }) => {
    const body = bfltFile({ text: TEXT, data: DATA, relocations: [0], flags });
    const clean = parsed(body);
    expect(clean).toMatchObject({ complete: true, limitations: [] });
    expect(clean.segments).toHaveLength(3);
    expect(parsed(Buffer.concat([body, tail]))).toEqual({
      ...clean,
      complete: false,
      limitations: [
        `${String(tail.length)} unmapped byte(s) at offset 0x${body.length.toString(16)} in the file are not exposed as entries.`,
      ],
    });
  },
);

it("reports unmapped bytes inside and after a compressed body", () => {
  const body = bfltFile({
    text: TEXT,
    data: DATA,
    trailingBytes: Buffer.from("extra"),
    flags: 0x05,
  });
  const image = parsed(Buffer.concat([body, Buffer.from("tail")]));
  expect(image.complete).toBe(false);
  expect(image.limitations).toEqual([
    "5 unmapped byte(s) at offset 0x58 in the inflated image are not exposed as entries.",
    `4 unmapped byte(s) at offset 0x${body.length.toString(16)} in the file are not exposed as entries.`,
  ]);
});

it("reports the second gzip member when it holds the data segment", () => {
  const header = bfltFile({ text: TEXT, data: DATA, flags: 0x05 }).subarray(
    0,
    64,
  );
  const first = gzipSync(TEXT);
  const second = gzipSync(DATA);
  const image = parsed(Buffer.concat([header, first, second]));
  expect(image.complete).toBe(false);
  expect(image.segments.map((segment) => segment.path)).toEqual(["text.bin"]);
  expect(image.limitations).toEqual([
    "The data segment ends at 0x58, past the 80-byte inflated image; data is not served.",
    `${String(second.length)} unmapped byte(s) at offset 0x${(64 + first.length).toString(16)} in the file are not exposed as entries.`,
  ]);
});

it("reports bytes after a compressed body whose segment offsets are inconsistent", () => {
  const body = bfltFile({ text: TEXT, data: DATA, flags: 0x05 });
  body.writeUInt32BE(0x20, 12);
  const image = parsed(Buffer.concat([body, Buffer.alloc(16, 0xff)]));
  expect(image.complete).toBe(false);
  expect(image.segments).toEqual([]);
  expect(image.limitations).toContain(
    `16 unmapped byte(s) at offset 0x${body.length.toString(16)} in the file are not exposed as entries.`,
  );
});

it("sizes the inflation limit by the loaded gzip member alone", () => {
  const body = bfltFile({ text: TEXT, data: DATA, flags: 0x05 });
  const bytes = Buffer.concat([body, gzipSync(Buffer.alloc(4096))]);
  const inflated = TEXT.length + DATA.length;
  expect(parsed(bytes, inflated).metadata.inflated_bytes).toBe(inflated);
  const refused = parsed(bytes, inflated - 1);
  expect(refused.metadata.inflated_bytes).toBeNull();
  expect(refused.limitations).toContainEqual(
    expect.stringContaining("artifact_limits.expanded_bytes budget"),
  );
});

it("serves the stored bytes when a compressed body is damaged before its end", () => {
  const body = bfltFile({ text: TEXT, data: DATA, flags: 0x05 });
  const flipped = (offset: number) => {
    const bytes = Buffer.from(body);
    bytes[offset]! ^= 0xff;
    return bytes;
  };
  for (const bytes of [
    flipped(64),
    flipped(65),
    flipped(66),
    flipped(body.length - 8),
    flipped(body.length - 1),
    body.subarray(0, -1),
    body.subarray(0, -9),
    body.subarray(0, 70),
  ]) {
    const image = parsed(bytes);
    expect(image.complete).toBe(false);
    expect(image.metadata.inflated_bytes).toBeNull();
    expect(image.limitations).toEqual([
      "The gzip body is not a readable gzip stream; only the stored compressed bytes are exposed.",
    ]);
    expect(
      image.segments.map((segment) => [segment.path, segment.bytes.length]),
    ).toEqual([["compressed-body.gz", bytes.length - 64]]);
  }
});
