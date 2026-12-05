/** Artifact tests for the constants blob locator.
 *
 * Fixtures prove reader boundary and
 * fail-closed behavior only.
 */
import { describe, expect, it } from "vitest";

import { locateNuitkaConstantsBlob } from "./NuitkaConstantsBlobLocator.js";
import type { NuitkaConstantsBlobLocation } from "./NuitkaConstantsBlobProbe.js";
import {
  bytecodeChunkPart,
  commercialProtectedConstantsBlob,
  constantsBlobWithHeader,
  constantsStream,
  elfRoDataCarrier,
  emptyBytecodeChunkRegion,
  fixtureCrc32,
  headerlessIncbinRegion,
  moduleConstantsBlobBody,
  NUITKA_BYTECODE_CHUNK_NAME,
  NUITKA_CONSTANTS_ANCHOR,
  peResource3Carrier,
  peWithoutResources,
} from "./Nuitka.fixture.js";

const assertLocated = (
  location: NuitkaConstantsBlobLocation,
): NuitkaConstantsBlobLocation & { kind: "located" } => {
  expect(location.kind).toBe("located");
  return location as NuitkaConstantsBlobLocation & { kind: "located" };
};

describe("legacy RT_RCDATA/3 locator", () => {
  it("locates the resource-3 blob behind its [crc32][size] header", async () => {
    const body = moduleConstantsBlobBody("hello_mod", [
      { kind: "text", value: "hello" },
    ]);
    const image = peResource3Carrier(constantsBlobWithHeader(body));

    const result = await locateNuitkaConstantsBlob(image);

    const located = assertLocated(result);
    expect(located.source).toBe("pe-resource-3");
    expect(located.headerOffset).not.toBeNull();
    expect(located.blobOffset).toBe((located.headerOffset ?? 0) + 8);
    expect(located.declaredSize).toBe(body.length);
    expect(located.declaredCrc32).toBe(fixtureCrc32(body));
    expect(located.headerLengthMatches).toBe(true);
    expect(located.firstChunkName).toBe(NUITKA_BYTECODE_CHUNK_NAME);
    expect(located.protection).toBe("open-source");
  });

  it("records a CRC mismatch without failing the operation (12)", async () => {
    const body = moduleConstantsBlobBody("hello_mod", [
      { kind: "text", value: "hello" },
    ]);
    const image = peResource3Carrier(
      constantsBlobWithHeader(body, { crcMode: "mismatch" }),
    );

    const result = await locateNuitkaConstantsBlob(image);

    const located = assertLocated(result);
    expect(located.declaredCrc32).not.toBe(fixtureCrc32(body));
    expect(located.headerLengthMatches).toBe(true);
    expect(located.limitations.join("\n")).toMatch(/crc/i);
  });

  it("flags a header whose declared size contradicts the resource length (12)", async () => {
    const body = moduleConstantsBlobBody("hello_mod", [
      { kind: "text", value: "hello" },
    ]);
    const image = peResource3Carrier(
      constantsBlobWithHeader(body, { sizeOverride: body.length + 16 }),
    );

    const result = await locateNuitkaConstantsBlob(image);

    const located = assertLocated(result);
    expect(located.headerLengthMatches).toBe(false);
    expect(located.limitations.length).toBeGreaterThan(0);
  });

  it("does not claim an opaque resource whose header contradicts its extent", async () => {
    // An ordinary RT_RCDATA/3 resource: zero CRC, zero declared size and
    // 32 opaque bytes. No header fact supports a Nuitka identification.
    const result = await locateNuitkaConstantsBlob(
      peResource3Carrier(Buffer.alloc(40)),
    );

    expect(result.kind).toBe("format-failure");
  });

  it("requires a chunk record behind a readable first name", async () => {
    // Any NUL-terminated string in an unrelated resource reads as a name;
    // the record behind it must parse and its part must close the values.
    const body = Buffer.concat([
      Buffer.from("not-a-chunk\0", "latin1"),
      Buffer.alloc(32, 0x41),
    ]);
    const image = peResource3Carrier(constantsBlobWithHeader(body));

    const result = await locateNuitkaConstantsBlob(image);

    expect(result.kind).toBe("format-failure");
  });
});

describe("headerless incbin anchor", () => {
  it("locates the .bytecode anchor in a bounded ELF section", async () => {
    const region = headerlessIncbinRegion([
      { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(2) },
    ]);
    const { bytes, payloadOffset } = elfRoDataCarrier(region);
    // The region keeps its leading carrier constants before the chunk
    // stream, so the blob boundary is the anchor's real position, not the
    // region start.
    const anchorOffset =
      payloadOffset + region.indexOf(NUITKA_CONSTANTS_ANCHOR);

    const result = await locateNuitkaConstantsBlob(bytes);

    const located = assertLocated(result);
    expect(located.source).toBe("headerless-incbin");
    expect(located.blobOffset).toBe(anchorOffset);
    expect(located.headerOffset).toBeNull();
    expect(located.declaredSize).toBeNull();
    expect(located.firstChunkName).toBe(NUITKA_BYTECODE_CHUNK_NAME);
  });

  it("bounds the module-mode blob at the end of its empty .bytecode chunk record", async () => {
    const region = emptyBytecodeChunkRegion();
    const { bytes, payloadOffset } = elfRoDataCarrier(region);
    const anchorOffset =
      payloadOffset + region.indexOf(NUITKA_CONSTANTS_ANCHOR);

    const located = assertLocated(await locateNuitkaConstantsBlob(bytes));

    expect(located.source).toBe("headerless-incbin");
    expect(located.blobOffset).toBe(anchorOffset);
    // `.bytecode\0`, u32 size, then the part `count 0` + end tag.
    expect(located.blobEnd).toBe(anchorOffset + 10 + 4 + 3);
    expect(located.firstChunkName).toBe(NUITKA_BYTECODE_CHUNK_NAME);
    // The one carrier byte after the record is not part of the blob.
    expect(located.limitations).toHaveLength(1);
  });

  it("stays absent when only chunk-like bytes exist without the anchor (13)", async () => {
    // A name/size/part sequence that never contains `.bytecode\0` must
    // not trigger an unbounded raw scan for a chunk stream.
    const { bytes } = elfRoDataCarrier(
      constantsStream([{ name: "hello", part: Buffer.alloc(8, 0x11) }]),
    );

    const result = await locateNuitkaConstantsBlob(bytes);

    expect(result.kind).toBe("absent");
  });

  it("rejects an anchor whose first chunk is smaller than a value count and an end tag (13)", async () => {
    // `.bytecode\0` among ordinary constants followed by bytes that happen
    // to parse into a size field: a part always holds at least a u16 count
    // and an end tag, so this stays a format failure, never a located blob.
    const region = Buffer.concat([
      Buffer.alloc(32, 0xab),
      NUITKA_CONSTANTS_ANCHOR,
      Buffer.from([0x01, 0x00, 0x00, 0x00, 0xaa, 0x00]),
    ]);
    const { bytes } = elfRoDataCarrier(region);

    const result = await locateNuitkaConstantsBlob(bytes);

    expect(result.kind === "format-failure" || result.kind === "unknown").toBe(
      true,
    );
  });

  it("rejects a located blob whose first chunk is out of bounds (13)", async () => {
    const region = headerlessIncbinRegion([
      {
        name: NUITKA_BYTECODE_CHUNK_NAME,
        part: Buffer.alloc(8),
        sizeOverride: 0xfffffff0,
      },
    ]);
    const { bytes } = elfRoDataCarrier(region);

    const result = await locateNuitkaConstantsBlob(bytes);

    expect(result.kind === "format-failure" || result.kind === "unknown").toBe(
      true,
    );
  });

  it("walks past the empty-named chunk and bounds the blob at its last record", async () => {
    const chunks = [
      { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
      { name: "", part: bytecodeChunkPart(2) },
      { name: "__main__", part: bytecodeChunkPart(1) },
    ];
    // Alignment zero fill and C string literals follow the blob inside the
    // carrier, as in the real Windows product.
    const region = headerlessIncbinRegion(chunks, {
      trailingCarrier: Buffer.concat([
        Buffer.alloc(9, 0),
        Buffer.from("__future__\0__hello__\0", "latin1"),
      ]),
    });
    const { bytes, payloadOffset } = elfRoDataCarrier(region);
    const anchorOffset =
      payloadOffset + region.indexOf(NUITKA_CONSTANTS_ANCHOR);

    const located = assertLocated(await locateNuitkaConstantsBlob(bytes));

    expect(located.blobOffset).toBe(anchorOffset);
    expect(located.blobEnd).toBe(anchorOffset + constantsStream(chunks).length);
    expect(located.firstChunkName).toBe(NUITKA_BYTECODE_CHUNK_NAME);
    expect(located.limitations).toHaveLength(1);
    expect(located.limitations[0]).toMatch(/30 bytes follow the last chunk/);
  });

  it("stops bounding at carrier bytes that are not a chunk record, zero fill or not", async () => {
    const chunks = [
      { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
      { name: "", part: bytecodeChunkPart(2) },
    ];
    const region = headerlessIncbinRegion(chunks, {
      trailingCarrier: Buffer.alloc(300, 0x2f),
    });
    const { bytes, payloadOffset } = elfRoDataCarrier(region);
    const anchorOffset =
      payloadOffset + region.indexOf(NUITKA_CONSTANTS_ANCHOR);

    const located = assertLocated(await locateNuitkaConstantsBlob(bytes));

    expect(located.blobEnd).toBe(anchorOffset + constantsStream(chunks).length);
  });

  it("rejects an anchor whose first chunk part does not end with the value end tag", async () => {
    const region = headerlessIncbinRegion([
      { name: NUITKA_BYTECODE_CHUNK_NAME, part: Buffer.alloc(8, 0x11) },
    ]);
    const { bytes } = elfRoDataCarrier(region);

    const result = await locateNuitkaConstantsBlob(bytes);

    expect(result.kind).toBe("format-failure");
  });

  it("keeps a walk that the budget cuts off unknown instead of absent or located", async () => {
    // The ELF64 header (64), three section headers (192) and the
    // section-name string table (19) precede the anchor scan. The scan must
    // read the whole section (its 8-byte carrier prefix, the region's 32
    // leading carrier bytes and the record) to reach the anchor; the walk
    // then needs the record again to reach the section end.
    const headerBytes = 64 + 3 * 64 + 19;
    const record = constantsStream([
      { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
    ]);
    const reachSectionEnd =
      headerBytes + (8 + 32 + record.length) + record.length;
    const { bytes } = elfRoDataCarrier(
      headerlessIncbinRegion([
        { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
      ]),
    );

    // One byte short of the section end cannot tell a blob end from a
    // record continuing past the cap: without a terminator that range
    // proves nothing.
    const capped = await locateNuitkaConstantsBlob(bytes, {
      metadataReadBytes: reachSectionEnd - 1,
    });
    expect(capped.kind).toBe("unknown");

    // Working control: exactly enough budget for the same walk bounds the
    // blob at the section end.
    const control = await locateNuitkaConstantsBlob(bytes, {
      metadataReadBytes: reachSectionEnd,
    });
    expect(control.kind).toBe("located");
  });
});

describe("protection identification and Windows module", () => {
  it("identifies the synthetic commercial marker and publishes no content", async () => {
    const image = peResource3Carrier(commercialProtectedConstantsBlob());

    const result = await locateNuitkaConstantsBlob(image);

    const located = assertLocated(result);
    expect(located.protection).toBe("commercial-data-hiding");
    expect(JSON.stringify(located)).not.toMatch(/modules|constants/i);
    expect(located.limitations.length).toBeGreaterThan(0);
  });

  it("keeps a resource-less, symbol-less Windows 4.3.5 module absent", async () => {
    const result = await locateNuitkaConstantsBlob(peWithoutResources());

    expect(result.kind).toBe("absent");
  });
});
