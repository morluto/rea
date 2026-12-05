/** Domain tests for the KAX/KAY member stream parser. */
import { describe, expect, it } from "vitest";

import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import {
  fixtureCrc32,
  kayGlobalPayload,
  kayPerFilePayload,
  kaxPayload,
  legacyResource27Body,
  misalignedNoCrcPayload,
  NUITKA_KAY_MAGIC,
  posixStreamRecord,
  streamTerminator,
  withPayloadLengthTrailer,
  type NuitkaFixtureMember,
  type NuitkaStreamFixtureOptions,
} from "./NuitkaStream.fixture.js";
import { NUITKA_VERSION_BOUNDARIES } from "./NuitkaWireFormat.js";
import {
  decompressKayGlobalPrefix,
  firstRecordParses,
  NUITKA_EXPANDED_BYTES_LIMIT_NAME,
  NUITKA_KAY_MAX_DECOMPRESSED_BYTES,
  parseKaxKayStream,
  probeKaxKayStreamFirstRecord,
  walkNuitkaMemberStream,
} from "./NuitkaKaxKayStreamParser.js";
import type {
  NuitkaStreamMember,
  NuitkaStreamMismatch,
  NuitkaStreamParseRequest,
  NuitkaStreamParseResult,
} from "./NuitkaKaxKayStreamParser.js";

export type {
  NuitkaStreamMember,
  NuitkaStreamMismatch,
  NuitkaStreamParseRequest,
  NuitkaStreamParseResult,
};

const posix = (
  members: readonly NuitkaFixtureMember[],
  extra: Partial<NuitkaStreamFixtureOptions> = {},
): NuitkaStreamFixtureOptions => ({ dialect: "posix", members, ...extra });

const windows = (
  members: readonly NuitkaFixtureMember[],
  extra: Partial<NuitkaStreamFixtureOptions> = {},
): NuitkaStreamFixtureOptions => ({ dialect: "windows", members, ...extra });

const dataMember = (name: string, content: string): NuitkaFixtureMember => ({
  name,
  flags: 0,
  content: Buffer.from(content, "utf8"),
});

describe("nuitka KAX/KAY stream parser: dialects and compression", () => {
  it("parses the POSIX plaintext KAX stream with flags semantics", async () => {
    const payload = kaxPayload(
      posix([
        { name: "hello.bin", flags: 1, content: Buffer.from("MACHO") },
        dataMember("lib/zlib.so", "so-bytes"),
        { name: "link", flags: 2, linkTarget: "lib/zlib.so" },
        {
          name: "data/数据.txt",
          flags: 0,
          content: Buffer.from("中文内容", "utf8"),
        },
      ]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.magic).toBe("KAX");
    expect(result.archiveMode).toBe("none");
    expect(result.checksumLayout).toBe("without-crc32");
    expect(result.entries.map((entry) => entry.sourceName)).toEqual([
      "hello.bin",
      "lib/zlib.so",
      "link",
      "data/数据.txt",
    ]);
    expect(result.entries[0]?.executable).toBe(true);
    expect(result.entries[0]?.declaredSize).toBe(5);
    expect(result.entries[1]?.executable).toBe(false);
    expect(result.entries[1]?.symlink).toBe(false);
    const link = result.entries[2];
    expect(link?.symlink).toBe(true);
    expect(link?.linkTarget).toBe("lib/zlib.so");
    expect(link?.declaredSize).toBeNull();
    expect(link?.contentOffset).toBeNull();
    expect(result.entries[3]?.sourceName).toBe("data/数据.txt");
    expect(result.zeroPaddingBytes).toBe(0);
  });

  it("parses the Windows dialect without a flags byte", async () => {
    const payload = kaxPayload(
      windows([
        { name: "hello.dll", content: Buffer.from("MZ...") },
        {
          name: "data\\数据-demo.txt",
          content: Buffer.from("数据", "utf16le"),
        },
      ]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "windows",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.entries).toHaveLength(2);
    for (const entry of result.entries) {
      expect(entry.flags).toBeNull();
      expect(entry.executable).toBeNull();
      expect(entry.symlink).toBeNull();
      expect(entry.linkTarget).toBeNull();
    }
    expect(result.entries[1]?.sourceName).toBe("data\\数据-demo.txt");
    expect(result.entries[1]?.declaredSize).toBe(4);
  });

  it("decompresses a KAY global single frame and records bounded zero padding (18)", async () => {
    const payload = kayGlobalPayload(
      posix([dataMember("hello.bin", "payload")], { innerZeroPadding: 24 }),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.magic).toBe("KAY");
    expect(result.archiveMode).toBe("single-stream");
    expect(result.entries.map((entry) => entry.sourceName)).toEqual([
      "hello.bin",
    ]);
    expect(result.zeroPaddingBytes).toBe(24);
  });

  it("rejects non-zero bytes after the terminator inside a closed carrier (18)", async () => {
    // Compress a stream that carries non-zero bytes past its terminator.
    const badStream = Buffer.concat([
      Buffer.concat([
        Buffer.from("only\0", "latin1"),
        Buffer.from([0]),
        Buffer.from([3, 0, 0, 0, 0, 0, 0, 0]),
        Buffer.from("abc", "latin1"),
      ]),
      streamTerminator("posix"),
      Buffer.from([0x42]),
    ]);
    const payload = Buffer.concat([
      Buffer.from("KAY", "latin1"),
      (await import("node:zlib")).zstdCompressSync(badStream),
    ]);

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("format-error");
    if (result.status !== "format-error") return;
    expect(result.failure).toMatchObject({ kind: "malformed" });
    expect(result.failure.detail).toMatch(/terminat|trailing/i);
  });

  it("parses KAY per-file frames with exact consumption and CRC layout", async () => {
    const first = Buffer.from("first-member", "utf8");
    const payload = kayPerFilePayload(
      posix(
        [
          { name: "hello.bin", flags: 1, content: first },
          dataMember("lib/zlib.so", "so"),
        ],
        { checksums: true },
      ),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.magic).toBe("KAY");
    expect(result.archiveMode).toBe("per-file-zstd");
    expect(result.checksumLayout).toBe("with-crc32");
    expect(result.entries[0]?.declaredSize).toBe(first.length);
    expect(result.entries[0]?.compressedSize).toBeGreaterThan(0);
    expect(result.entries[0]?.crc32).toBe(fixtureCrc32(first));
  });

  it("determines the per-file checksum layout uniquely without CRC fields", async () => {
    const payload = kayPerFilePayload(posix([dataMember("only.bin", "xyz")]));

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.archiveMode).toBe("per-file-zstd");
    expect(result.checksumLayout).toBe("without-crc32");
  });
});

describe("nuitka KAX/KAY stream parser: trailer and CRC evidence grading", () => {
  it("strips the self-evident u64 length trailer only when it matches", async () => {
    const options = posix([dataMember("a", "abc")]);
    const trailerPayload = withPayloadLengthTrailer(kaxPayload(options));

    const stripped = parseKaxKayStream({
      payload: trailerPayload,
      dialect: "posix",
      closedCarrier: true,
      carrierLength: trailerPayload.length,
    });
    expect(stripped.status).toBe("parsed");
    if (stripped.status === "parsed")
      expect(stripped.trailerStripped).toBe(true);

    const zeroTrailer = Buffer.concat([kaxPayload(options), Buffer.alloc(8)]);
    const kept = parseKaxKayStream({
      payload: zeroTrailer,
      dialect: "posix",
      closedCarrier: true,
      carrierLength: zeroTrailer.length,
    });
    // 8 zero bytes are not a payload length: carrierLength - 8 equals the
    // payload size, not 0, so the trailer must stay part of the payload.
    expect(kept.status).toBe("parsed");
    if (kept.status === "parsed") expect(kept.trailerStripped).toBe(false);

    const noTrailer = parseKaxKayStream({
      payload: kaxPayload(options),
      dialect: "posix",
      closedCarrier: true,
    });
    expect(noTrailer.status).toBe("parsed");
    if (noTrailer.status === "parsed")
      expect(noTrailer.trailerStripped).toBe(false);
  });

  it("grades CRC field evidence: consistent caching stream wins", async () => {
    const payload = kaxPayload(
      posix([dataMember("a", "abc"), dataMember("b", "xyz")], {
        checksums: true,
      }),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.checksumLayout).toBe("with-crc32");
    for (const entry of result.entries) {
      expect(entry.checksumDeclared).toBe(true);
      expect(entry.crcStatus).toBe("declared");
    }
    expect(result.entries[0]?.crc32).toBe(fixtureCrc32(Buffer.from("abc")));
  });

  it("prefers the without-CRC reading when the with-CRC reading mismatches", async () => {
    const result = parseKaxKayStream({
      payload: misalignedNoCrcPayload(),
      dialect: "posix",
      closedCarrier: true,
    });

    // The misaligned with-CRC reading is structurally complete but its CRCs
    // contradict the content, so the correct without-CRC member set wins.
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.checksumLayout).toBe("without-crc32");
    expect(result.entries.map((entry) => entry.sourceName)).toEqual(["a", "b"]);
    expect(result.entries.map((entry) => entry.declaredSize)).toEqual([12, 4]);
    expect(result.entries.every((entry) => entry.checksumDeclared)).toBe(false);
  });

  it("chooses the layout before the mismatch policy applies", async () => {
    const result = parseKaxKayStream({
      payload: misalignedNoCrcPayload(),
      dialect: "posix",
      closedCarrier: true,
      crcMismatchPolicy: "record-and-continue",
    });

    // The same stream keeps its without-CRC layout under either policy: a
    // with-CRC reading whose CRCs contradict the content is not the
    // stream's layout, and the policy only decides what happens to a
    // mismatch once no consistent reading exists.
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.checksumLayout).toBe("without-crc32");
    expect(result.entries.map((entry) => entry.sourceName)).toEqual(["a", "b"]);
    expect(result.mismatches).toBeUndefined();
  });

  it("fails integrity instead of downgrading when a caching stream is corrupted", async () => {
    const withCrc = kaxPayload(
      posix([dataMember("a", "abc"), dataMember("b", "def")], {
        checksums: true,
      }),
    );
    // Flip the first member's declared CRC (the field sits between size
    // and content) so the with-CRC reading stays structurally complete
    // but no longer consistent.
    const crcOffset = withCrc.indexOf(Buffer.from("abc")) - 4;
    withCrc.writeUInt32LE(0xdeadbeef, crcOffset);

    const result = parseKaxKayStream({
      payload: withCrc,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("integrity-error");
    if (result.status !== "integrity-error") return;
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]?.entryIndex).toBe(0);
    expect(result.mismatches[0]?.declaredCrc32).toBe(0xdeadbeef);
    expect(result.mismatches[0]?.actualCrc32).toBe(
      fixtureCrc32(Buffer.from("abc")),
    );
  });

  it("maps CRC field value 0 to not-declared and never to an expected value", async () => {
    const payload = kaxPayload(
      posix([{ ...dataMember("a", "abc"), crc32: "zero" }]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    const entry = result.entries[0];
    expect(entry?.checksumDeclared).toBe(true);
    expect(entry?.crc32).toBeNull();
    expect(entry?.crcStatus).toBe("not-declared");
    expect(result.checksumLayout).toBe("with-crc32");
  });

  it("accepts an empty member's stored CRC 1 as the producer's zero-to-one value", () => {
    // `crc32 or 1`: the empty member computes 0 and a caching build stores
    // 1. The read must compare the stored form, not the raw computed zero.
    const payload = kaxPayload(
      posix([
        {
          name: "empty.bin",
          flags: 0,
          content: Buffer.alloc(0),
          crc32: 1,
        },
      ]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.checksumLayout).toBe("with-crc32");
    expect(result.entries[0]?.crcStatus).toBe("declared");
    expect(result.entries[0]?.crc32).toBe(1);
    expect("mismatches" in result).toBe(false);
  });

  it("does not let an unchecked CRC reading override the alternate count stop", () => {
    // The wrong no-CRC reading starts four bytes early and returns one
    // shifted member; the complete three-member no-CRC reading hits the
    // record cap. The unverified reading must not win that stop.
    const members = [
      {
        name: "one.bin",
        flags: 0,
        content: Buffer.from("0000000044415441", "hex"),
      },
      { name: "next", flags: 0, content: Buffer.alloc(1) },
      { name: "third", flags: 0, content: Buffer.alloc(1) },
    ];
    const trailing = {
      name: "trailing.bin",
      flags: 0,
      content: Buffer.alloc(1),
    };
    const kax = kaxPayload({
      dialect: "posix",
      members,
      tailAfterTerminate: Buffer.concat([
        posixStreamRecord(trailing),
        streamTerminator("posix"),
      ]),
    });
    const kay = Buffer.concat([
      NUITKA_KAY_MAGIC,
      zstdCompressSync(
        Buffer.concat([
          ...members.map((member) => posixStreamRecord(member)),
          streamTerminator("posix"),
          posixStreamRecord(trailing),
        ]),
      ),
    ]);

    for (const payload of [kax, kay]) {
      const result = parseKaxKayStream({
        payload,
        dialect: "posix",
        closedCarrier: false,
        maxRecords: 2,
      });

      expect(result.status).toBe("format-error");
      if (result.status !== "format-error") continue;
      expect(result.failure.kind).toBe("limit");
    }
  });

  it("keeps a verified CRC reading when trailing bytes stop the alternate", () => {
    // The no-CRC interpretation starts four bytes early and continues into
    // section bytes after the terminator, hitting the record cap. The
    // checksummed reading stops at the real terminator and must win.
    const content = Buffer.alloc(4);
    const member = {
      name: "only.bin",
      flags: 0,
      content,
      crc32: fixtureCrc32(content),
    };
    const extra = { name: "next", flags: 0, content: Buffer.alloc(1) };
    const kax = kaxPayload({
      dialect: "posix",
      members: [member],
      checksums: true,
      tailAfterTerminate: Buffer.concat([
        posixStreamRecord(extra),
        streamTerminator("posix"),
      ]),
    });
    const kay = Buffer.concat([
      NUITKA_KAY_MAGIC,
      zstdCompressSync(
        Buffer.concat([
          posixStreamRecord(member),
          streamTerminator("posix"),
          posixStreamRecord(extra),
        ]),
      ),
    ]);

    for (const payload of [kax, kay]) {
      const result = parseKaxKayStream({
        payload,
        dialect: "posix",
        closedCarrier: false,
        maxRecords: 2,
      });

      expect(result.status).toBe("parsed");
      if (result.status !== "parsed") continue;
      expect(result.checksumLayout).toBe("with-crc32");
      expect(result.entries.map((entry) => entry.sourceName)).toEqual([
        "only.bin",
      ]);
    }
  });

  it("does not count member-content trailing zeros as stream padding", async () => {
    const payload = kaxPayload(
      posix([
        dataMember("zlib.so", "so\0\0\0\0"),
        dataMember("last", "end\0\0"),
      ]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.zeroPaddingBytes).toBe(0);
    expect(result.entries[0]?.declaredSize).toBe(6);
  });
});

describe("nuitka KAX/KAY stream parser: rejection kinds", () => {
  it("rejects a bare magic whose field stream cannot self-consistently parse", async () => {
    const payload = Buffer.concat([
      Buffer.from("KAX", "latin1"),
      Buffer.from([0xff, 0xff, 0xff, 0x7f]),
    ]);

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result).toMatchObject({
      status: "format-error",
      failure: { kind: "truncated", field: "member name" },
      entryIndex: 0,
      offset: 3,
    });
  });

  it("fails a truncated per-file frame and keeps prior members observable (19)", async () => {
    const payload = kayPerFilePayload(
      posix([dataMember("a", "abc"), dataMember("b", "defgh")]),
    );
    // Cut inside the second member's zstd frame.
    const truncated = payload.subarray(0, payload.length - 2);

    const result = parseKaxKayStream({
      payload: truncated,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result).toMatchObject({
      status: "format-error",
      failure: { kind: "truncated" },
      entryIndex: 1,
    });
  });
});

describe("nuitka KAX/KAY stream parser: admission before allocation", () => {
  it("stops a per-file frame beyond the caller's remaining expanded bytes before inflating it", () => {
    const payload = kayPerFilePayload(
      posix([dataMember("a", "abc"), dataMember("big", "x".repeat(4096))]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
      expandedBytesRemaining: 100,
    });

    expect(result.status).toBe("format-error");
    if (result.status !== "format-error") return;
    expect(result.failure).toMatchObject({
      kind: "limit",
      limit: {
        name: NUITKA_EXPANDED_BYTES_LIMIT_NAME,
        maximum: 97,
        required: 4096,
      },
    });
    expect(result.entryIndex).toBe(1);
  });

  it("stops a per-file first frame beyond the probe's remaining expanded bytes", async () => {
    const payload = kayPerFilePayload(
      posix([dataMember("big", "x".repeat(4096))]),
    );
    const request = {
      payload,
      dialect: "posix" as const,
      closedCarrier: true,
    };

    const stopped = await probeKaxKayStreamFirstRecord({
      ...request,
      expandedBytesRemaining: 100,
    });
    expect(stopped.status).toBe("format-error");
    if (stopped.status !== "format-error") return;
    expect(stopped.failure).toMatchObject({
      kind: "limit",
      limit: {
        name: NUITKA_EXPANDED_BYTES_LIMIT_NAME,
        maximum: 100,
        required: 4096,
      },
    });

    // Working control: the same first frame is admitted with enough budget.
    const control = await probeKaxKayStreamFirstRecord({
      ...request,
      expandedBytesRemaining: 4096,
    });
    expect(control.status).toBe("located");
  });

  it("propagates a caller's cancellation instead of reporting a failed frame", async () => {
    const payload = kayGlobalPayload({
      dialect: "posix",
      members: [{ name: "hello", flags: 1, content: Buffer.from("print") }],
    });
    const controller = new AbortController();
    controller.abort(new Error("caller stopped"));

    await expect(
      probeKaxKayStreamFirstRecord(
        { payload, dialect: "posix", closedCarrier: true },
        controller.signal,
      ),
    ).rejects.toThrow("caller stopped");
  });

  it("reports no checksum for a symlink under the with-CRC layout", () => {
    const result = parseKaxKayStream({
      payload: kaxPayload({
        dialect: "posix",
        checksums: true,
        members: [{ name: "link", flags: 2, linkTarget: "lib/zlib.so" }],
      }),
      dialect: "posix",
      closedCarrier: true,
      crcMismatchPolicy: "record-and-continue",
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.checksumLayout).toBe("with-crc32");
    // A symlink stores its target name only: no CRC field exists to declare.
    expect(result.entries[0]).toMatchObject({
      symlink: true,
      checksumDeclared: false,
      crcStatus: "absent",
      crc32: null,
    });
  });

  it("bounds a per-file frame by its declared size instead of inflating past it", async () => {
    const frame = zstdCompressSync(Buffer.from("abcdef", "latin1"));
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(2n);
    const frameLength = Buffer.alloc(4);
    frameLength.writeUInt32LE(frame.length);
    // A caching record (CRC field present), so the with-CRC first-record
    // reading is the true one the probe reports.
    const payload = Buffer.concat([
      NUITKA_KAY_MAGIC,
      Buffer.from("a\0", "latin1"),
      Buffer.from([0]),
      size,
      Buffer.alloc(4),
      frameLength,
      frame,
      streamTerminator("posix"),
    ]);

    const probe = await probeKaxKayStreamFirstRecord({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(probe.status).toBe("format-error");
    if (probe.status !== "format-error") return;
    expect(probe.failure).toMatchObject({ kind: "malformed" });
    expect(probe.failure.detail).toMatch(/declared 2 bytes/);
  });

  it("stops at maxRecords before the terminator and reports the record allowance", () => {
    const payload = kaxPayload(
      posix([
        dataMember("a", "abc"),
        dataMember("b", "xyz"),
        dataMember("c", "q"),
      ]),
    );
    const request = {
      payload,
      dialect: "posix" as const,
      closedCarrier: true,
    };

    const stopped = parseKaxKayStream({ ...request, maxRecords: 2 });
    expect(stopped).toMatchObject({
      status: "format-error",
      entryIndex: 2,
      failure: { kind: "limit" },
    });
    // A stream that terminates inside the allowance parses as before.
    expect(parseKaxKayStream({ ...request, maxRecords: 3 }).status).toBe(
      "parsed",
    );
  });
});

describe("nuitka legacy version shapes", () => {
  // The supported boundary record for the shape under test must exist in
  // the version table; field sets are asserted structurally, never from
  // the version number.
  const expectSupportedBoundary = (
    feature: (typeof NUITKA_VERSION_BOUNDARIES)[number]["feature"],
  ): void => {
    const boundary = NUITKA_VERSION_BOUNDARIES.find(
      (record) => record.feature === feature,
    );
    expect(boundary, `version table must record ${feature}`).toBeDefined();
    expect(boundary?.support).toBe("supported");
  };

  it("parses the 4.0.8 resource-27 KAX shape with its u64 length trailer", () => {
    // Real 4.0.8-py310 onefile: plaintext KAX, 4 members, no CRC, closed
    // resource-27 carrier whose tail u64 equals resource size - 8.
    const payload = legacyResource27Body(
      kaxPayload(
        windows([
          dataMember("hello.dll", "MZ..."),
          dataMember("libz.dll", "so"),
          dataMember("python.dll", "PYD"),
          dataMember("app.exe", "entry"),
        ]),
      ),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "windows",
      closedCarrier: true,
      carrierLength: payload.length,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.magic).toBe("KAX");
    expect(result.archiveMode).toBe("none");
    expect(result.checksumLayout).toBe("without-crc32");
    expect(result.trailerStripped).toBe(true);
    expect(result.entries).toHaveLength(4);
    expect(result.entries.every((entry) => entry.flags === null)).toBe(true);
    expectSupportedBoundary("kax-kay-stream");
  });

  it("parses the 4.0.8 resource-27 caching shape with every CRC matching", () => {
    const payload = legacyResource27Body(
      kaxPayload(
        windows([dataMember("a.dll", "aaa"), dataMember("b.dll", "bbb")], {
          checksums: true,
        }),
      ),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "windows",
      closedCarrier: true,
      carrierLength: payload.length,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.checksumLayout).toBe("with-crc32");
    expect(result.entries).toHaveLength(2);
    expect(
      result.entries.every(
        (entry) => entry.crcStatus === "declared" && entry.crc32 !== null,
      ),
    ).toBe(true);
    expectSupportedBoundary("per-member-crc");
  });

  it("parses the 1.9.7-era KAY global shape (source-evidence line format)", () => {
    // 1.9.7–4.3.5 source keeps the same KAY global line format; no real
    // 1.9.7 product exists, so this shape rests on source evidence only.
    const payload = kayGlobalPayload(
      windows([{ name: "hello.dll", content: Buffer.from("MZ...") }]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "windows",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.magic).toBe("KAY");
    expect(result.archiveMode).toBe("single-stream");
    expect(result.checksumLayout).toBe("without-crc32");
    expect(result.entries[0]?.sourceName).toBe("hello.dll");
    expectSupportedBoundary("kax-kay-stream");
  });

  it("parses the 1.9.7-era KAX plaintext shape (source-evidence line format)", () => {
    const payload = kaxPayload(
      posix([{ name: "hello.bin", flags: 1, content: Buffer.from("ELF") }]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.magic).toBe("KAX");
    expect(result.archiveMode).toBe("none");
    expect(result.entries[0]?.executable).toBe(true);
    expectSupportedBoundary("kax-kay-stream");
  });
});

describe("nuitka member stream identification walk", () => {
  it("shares one byte allowance across repeated partial walks", () => {
    // A stream with records but no terminator consumes its whole extent and
    // ends malformed. Two such walks must draw from the same allowance, so
    // the second stops as `budget` instead of rescanning the bytes.
    const bytes = Buffer.concat(
      Array.from({ length: 100 }, () =>
        posixStreamRecord(dataMember("a", "x")),
      ),
    );
    const budget = { remainingBytes: bytes.length + 16 };

    const first = walkNuitkaMemberStream(
      bytes,
      0,
      bytes.length,
      { dialect: "posix", withCrc: false, perFile: false },
      budget,
    );
    const second = walkNuitkaMemberStream(
      bytes,
      0,
      bytes.length,
      { dialect: "posix", withCrc: false, perFile: false },
      budget,
    );

    expect(first.status).toBe("malformed");
    expect(second.status).toBe("budget");
    expect(budget.remainingBytes).toBe(0);
  });

  it("charges a failed name search against the shared walk allowance", () => {
    // A rejected walk that never frames a record must still spend the bytes
    // its name search examined; otherwise every repeated KAX-shaped site
    // rescans the remaining section for free.
    const bytes = Buffer.from("KAXunterminated", "latin1");
    const layout = {
      dialect: "posix" as const,
      withCrc: false,
      perFile: false,
    };
    const budget = { remainingBytes: bytes.length + 1 };

    const first = walkNuitkaMemberStream(
      bytes,
      0,
      bytes.length,
      layout,
      budget,
    );
    const second = walkNuitkaMemberStream(
      bytes,
      0,
      bytes.length,
      layout,
      budget,
    );

    expect(first.status).toBe("malformed");
    expect(second.status).toBe("budget");
    expect(budget.remainingBytes).toBe(0);
  });

  it("walks a POSIX symlink record by its target name", () => {
    const bytes = Buffer.concat([
      posixStreamRecord({
        name: "link",
        flags: 0b10,
        linkTarget: "target.bin",
      }),
      streamTerminator("posix"),
    ]);

    const result = walkNuitkaMemberStream(bytes, 0, bytes.length, {
      dialect: "posix",
      withCrc: false,
      perFile: false,
    });

    expect(result).toEqual({
      status: "terminated",
      terminatorEnd: bytes.length,
    });
  });

  it("keeps invalid symlink target bytes as reversible hex", () => {
    // 0xff is not valid UTF-8: the decoded text escapes it, while the exact
    // target bytes must survive for later comparison.
    const payload = kaxPayload(
      posix([
        {
          name: "link",
          flags: 0b10,
          linkTargetBytes: Buffer.from([0x66, 0x6f, 0x6f, 0xff]),
        },
      ]),
    );

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: true,
    });

    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    const link = result.entries[0];
    expect(link?.linkTarget).toBe("foo\\xff");
    expect(link?.linkTargetHex).toBe("666f6fff00");
  });
});

describe("nuitka KAY global prefix decompression", () => {
  // One narrow-byte record plus the empty-name terminator, followed by
  // enough zero padding that a whole-frame decompress would be expensive.
  const largeGlobalFrame = (paddingBytes: number): Buffer => {
    const stream = Buffer.concat([
      posixStreamRecord(dataMember("hello.bin", "bytes")),
      streamTerminator("posix"),
      Buffer.alloc(paddingBytes),
    ]);
    return Buffer.concat([NUITKA_KAY_MAGIC, zstdCompressSync(stream)]);
  };

  it("stops decompressing once a first member record resolves", async () => {
    const padding = 16 * 1024 * 1024;
    const frame = largeGlobalFrame(padding);
    const result = await decompressKayGlobalPrefix(
      frame.subarray(NUITKA_KAY_MAGIC.length),
      (plain) => firstRecordParses(plain, "posix", false),
    );

    expect(result.failed).toBeNull();
    expect(result.truncated).toBe(false);
    expect(result.complete).toBe(false);
    // The whole padded frame decompresses to padding + record bytes; the
    // prefix must stop far earlier.
    expect(result.decompressedBytes).toBeLessThan(padding);
    expect(firstRecordParses(result.plain, "posix", false)).toBe(true);
  });

  it("returns the full frame when acceptance never succeeds, matching whole-frame output", async () => {
    const frame = largeGlobalFrame(64 * 1024);
    const prefix = await decompressKayGlobalPrefix(
      frame.subarray(NUITKA_KAY_MAGIC.length),
      () => false,
    );

    expect(prefix.complete).toBe(true);
    expect(prefix.truncated).toBe(false);
    const whole = zstdDecompressSync(frame.subarray(NUITKA_KAY_MAGIC.length));
    expect(prefix.plain.equals(whole)).toBe(true);
    expect(prefix.decompressedBytes).toBe(whole.length);
  });

  it("stops at the 256 MiB fixed allowance and reports truncated", async () => {
    const limit = NUITKA_KAY_MAX_DECOMPRESSED_BYTES;
    const frame = largeGlobalFrame(limit + 1);
    const prefix = await decompressKayGlobalPrefix(
      frame.subarray(NUITKA_KAY_MAGIC.length),
      () => false,
    );

    expect(prefix.truncated).toBe(true);
    expect(prefix.complete).toBe(false);
    expect(prefix.decompressedBytes).toBeGreaterThan(limit);
    expect(prefix.plain.length).toBe(limit);
  });

  it("reports a whole frame beyond the fixed allowance as a limit failure", () => {
    const payload = largeGlobalFrame(NUITKA_KAY_MAX_DECOMPRESSED_BYTES + 1);

    const result = parseKaxKayStream({
      payload,
      dialect: "posix",
      closedCarrier: false,
    });

    expect(result.status).toBe("format-error");
    if (result.status !== "format-error") return;
    expect(result.failure).toMatchObject({
      kind: "limit",
      limit: { name: "Nuitka KAY global frame" },
    });
  });
});
