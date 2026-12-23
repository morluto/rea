import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import {
  inventoryArtifact,
  materializeArtifactInventory,
  scanCanonicalArtifactInventory,
} from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { DEFAULT_XBE_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import {
  XBE_FIXTURE_BASE,
  XBE_FIXTURE_TITLE_ID,
  xbe,
} from "../domain/xbe.fixture.js";
import { XBE_FIELD, XBE_LIBRARY_VERSION_BYTES } from "../domain/xbe.js";
import { XbeArtifactReader } from "./XbeArtifactReader.js";

const write = (bytes: Buffer, name = "default.xbe"): Promise<string> =>
  createTestTempFile("rea-xbe-", name, bytes);

describe("XBE reader", () => {
  it("serves the headers and each section as stored ranges", async () => {
    const image = xbe();
    const result = await readArtifactEntries(
      new XbeArtifactReader(await write(image)),
    );
    expect(result.metadata).toMatchObject({
      kind: "xbe",
      base_address: 0x1_0000,
      certificate: { title_id: XBE_FIXTURE_TITLE_ID, title_name: "Test Title" },
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect([...result.contents.keys()].sort()).toEqual([
      "header.bin",
      "section-0.bin",
      "section-1.bin",
    ]);
    expect(
      result.contents.get("header.bin")?.equals(image.subarray(0, 0x1000)),
    ).toBe(true);
    expect(
      result.contents
        .get("section-0.bin")
        ?.equals(image.subarray(0x1000, 0x1800)),
    ).toBe(true);
    expect(
      result.contents
        .get("section-1.bin")
        ?.equals(image.subarray(0x1800, 0x1a00)),
    ).toBe(true);
  });

  it("extracts a section with its exact bytes", async () => {
    const image = xbe();
    const path = await write(image);
    const snapshot = await scanCanonicalArtifactInventory(path);
    const output = join(await createTestTempDirectory("rea-xbe-out-"), "out");
    const extracted = await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "xbe",
        outputRoot: output,
        occurrenceIds: snapshot.occurrences
          .filter((row) => row.logical_path === "section-0.bin")
          .map((row) => row.occurrence_id),
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    );
    expect(extracted.artifacts.map((row) => row.relative_path)).toEqual([
      "section-0.bin",
    ]);
    expect(
      (await readFile(join(output, "section-0.bin"))).equals(
        image.subarray(0x1000, 0x1800),
      ),
    ).toBe(true);
  });

  it("classifies by magic, ignoring the name", async () => {
    const image = xbe();
    expect(classifyArtifactBytesAtPath("default.xbe", image)).toEqual({
      kind: "container",
      format: "xbe",
    });
    expect(
      await parseBinaryTarget(await write(image, "main.bin")),
    ).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "xbe" },
    });
  });

  it("inventories a section cut short by the file as unknown coverage", async () => {
    const image = xbe({ fileBytes: 0x1900 });
    const graph = await inventoryArtifact(await write(image));
    expect(graph.manifest.root_format).toBe("xbe");
    expect(graph.manifest.root_sha256).toBe(
      createHash("sha256").update(image).digest("hex"),
    );
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences.find((row) => row.logical_path === "section-1.bin")
        ?.format_metadata,
    ).toMatchObject({ kind: "xbe-entry", name: ".data", raw_size: 0x200 });
  });

  it.each<[string, Buffer, readonly string[]]>([
    [
      "appended data",
      Buffer.concat([xbe(), Buffer.alloc(0x11000), Buffer.alloc(25, 0x41)]),
      ["25 nonzero byte(s)", "the first at offset 0x12a00"],
    ],
    [
      "data between the headers and the first section",
      xbe({ headersBytes: 0x600, gapByte: 0x41 }),
      ["1 nonzero byte(s)", "the first at offset 0x800"],
    ],
  ])("reports %s that no member holds", async (_, image, parts) => {
    const { coverage, contents } = await readArtifactEntries(
      new XbeArtifactReader(await write(image)),
    );
    expect(contents.size).toBe(3);
    expect(coverage[0]?.status).toBe("unknown");
    expect(coverage[0]?.limitations).toHaveLength(1);
    for (const part of parts)
      expect(coverage[0]?.limitations[0]).toContain(part);
  });

  it("accepts zero padding around the sections", async () => {
    const image = Buffer.concat([
      xbe({ headersBytes: 0x600 }),
      Buffer.alloc(0x600),
    ]);
    const { coverage } = await readArtifactEntries(
      new XbeArtifactReader(await write(image)),
    );
    expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("stops the padding scan at the expanded-bytes allowance", async () => {
    const image = Buffer.concat([
      xbe({ headersBytes: 0x600 }),
      Buffer.alloc(0x2000),
      Buffer.of(0x41),
    ]);
    const path = await write(image);
    const limited = await readArtifactEntries(
      new XbeArtifactReader(path, undefined, undefined, 0x1000),
    );
    expect(limited.contents.size).toBe(3);
    expect(limited.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          expect.stringMatching(
            /^6657 byte\(s\) .* first at offset 0x2000, were not checked .*expanded_bytes \(4096 bytes\)\. Raise that limit/u,
          ),
        ],
      },
    ]);
    const full = await readArtifactEntries(new XbeArtifactReader(path));
    expect(full.coverage[0]?.limitations).toEqual([
      expect.stringContaining("1 nonzero byte(s)"),
    ]);
  });

  it("refuses an image header cut short with the offset where the file ends", async () => {
    const image = xbe().subarray(0, 0x100);
    await expect(
      readArtifactEntries(new XbeArtifactReader(await write(image))),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { kind: "truncated", format: "xbe", offset: 0x100 },
    });
    expect(await parseBinaryTarget(await write(image))).toMatchObject({
      ok: false,
      error: { constraint: "file_format_rejected" },
    });
  });

  it("refuses a library table that fills headers over the default limit", async () => {
    const headersBytes = DEFAULT_XBE_READER_LIMITS.header_bytes + 0x10;
    const image = Buffer.concat([
      xbe({ headersBytes, dataRawBytes: 0 }),
      Buffer.alloc(headersBytes - 0x1a00),
    ]);
    const libraryCount = (headersBytes - 0x2000) / XBE_LIBRARY_VERSION_BYTES;
    image.writeUInt32LE(libraryCount, XBE_FIELD.libraryVersionCount);
    image.writeUInt32LE(
      XBE_FIXTURE_BASE + 0x2000,
      XBE_FIELD.libraryVersionsAddress,
    );
    const path = await write(image);
    await expect(
      readArtifactEntries(new XbeArtifactReader(path)),
    ).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.xbe.header_bytes",
        effective_value: DEFAULT_XBE_READER_LIMITS.header_bytes,
        unit: "bytes",
        required_value: headersBytes,
        can_increase: true,
      },
    });
    const admitted = await readArtifactEntries(
      new XbeArtifactReader(path, undefined, { header_bytes: headersBytes }),
    );
    expect(admitted.metadata).toMatchObject({
      headers_bytes: headersBytes,
      library_versions: expect.objectContaining({ length: libraryCount }),
    });
  });

  it("applies the header limit to the bytes the file holds", async () => {
    const path = await write(xbe({ headersBytes: 0x4000_0000 }));
    const result = await readArtifactEntries(
      new XbeArtifactReader(path, undefined, { header_bytes: 0x1a00 }),
    );
    expect(result.coverage[0]?.status).toBe("unknown");
    await expect(
      readArtifactEntries(
        new XbeArtifactReader(path, undefined, { header_bytes: 0x19ff }),
      ),
    ).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.xbe.header_bytes",
        required_value: 0x1a00,
      },
    });
  });

  it.each([16, 0x1000])(
    "charges the headers and sections against %i expanded bytes",
    async (budget) => {
      const reader = new XbeArtifactReader(
        await write(xbe()),
        undefined,
        undefined,
        budget,
      );
      try {
        await expect(async () => {
          for await (const entry of reader.entries()) void entry;
        }).rejects.toMatchObject({
          reason: "limit",
          readerLimit: {
            parameter: "artifact_limits.expanded_bytes",
            effective_value: budget,
          },
        });
      } finally {
        await reader.close();
      }
    },
  );
});
