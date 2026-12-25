import { resolveArtifactReaderLimits } from "../domain/artifactReaderLimits.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { ApplePefArtifactReader } from "./ApplePefArtifactReader.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import {
  SAMPLE_CONST_DATA,
  SAMPLE_PIDATA,
  SAMPLE_PPC_CODE,
  applePefContainer,
} from "../domain/apple/pef.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const writePef = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-pef-", name, bytes);

const readAll = async (reader: ApplePefArtifactReader) => {
  const coverage: unknown[] = [];
  const entries = [];
  for await (const entry of reader.entries(undefined, {
    onCoverage: (value) => coverage.push(value),
  }))
    entries.push(entry);
  return { entries, coverage, metadata: reader.formatMetadata() };
};

it("inventories a PowerPC PEF container and extracts stored sections byte-identically", async () => {
  const bytes = applePefContainer();
  const path = await writePef("ClassicApp.pef", bytes);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("apple-pef");
  expect(snapshot.coverage).toMatchObject({
    scope: "container-entries",
    status: "complete",
  });

  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({
    format_metadata: {
      kind: "apple-pef",
      tag1: "Joy!",
      tag2: "peff",
      architecture: "pwpc",
      format_version: 1,
      loader: {
        imported_library_count: 2,
        total_imported_symbol_count: 3,
        exported_symbol_count: 2,
      },
    },
  });

  const codeOccurrence = snapshot.occurrences.find(
    (row) => row.logical_path === "sections/0-code-text.bin",
  );
  expect(codeOccurrence).toMatchObject({
    executable: true,
    format_metadata: {
      kind: "apple-pef-entry",
      role: "section",
      section_index: 0,
      section_kind: "code",
      packed_size: SAMPLE_PPC_CODE.length,
    },
  });

  const directory = await createTestTempDirectory("rea-pef-extract-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "apple-pef",
      outputRoot: join(directory, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(
      (
        await readFile(join(extracted.output_root, "sections/0-code-text.bin"))
      ).equals(SAMPLE_PPC_CODE),
    ).toBe(true);
    expect(
      (
        await readFile(
          join(extracted.output_root, "sections/1-constant-const.bin"),
        )
      ).equals(SAMPLE_CONST_DATA),
    ).toBe(true);
    const headerBytes = await readFile(
      join(extracted.output_root, "header.bin"),
    );
    expect(headerBytes.subarray(0, 8).toString("ascii")).toBe("Joy!peff");
  } finally {
    await resourceScope.close();
  }
});

it("serves pidata as stored opcodes with a limitation and does not expand it", async () => {
  const bytes = applePefContainer({
    architecture: "m68k",
    sections: [
      { sectionKind: 0, shareKind: 4, data: Buffer.from([0x4e, 0x75]) },
      {
        sectionKind: 2,
        shareKind: 1,
        totalSize: 256,
        unpackedSize: 128,
        data: SAMPLE_PIDATA,
      },
    ],
  });
  const path = await writePef("LegacyFragment", bytes);
  const reader = new ApplePefArtifactReader(path);
  try {
    const { entries, coverage } = await readAll(reader);
    expect(entries.map((entry) => entry.path)).toEqual([
      "header.bin",
      "sections/0-code.bin",
      "sections/1-pattern-initialized-data.bin",
    ]);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining("pidata")],
      },
    ]);
    const stored = await buffer(await reader.open(entries[2]!));
    expect(stored.equals(SAMPLE_PIDATA)).toBe(true);
  } finally {
    await reader.close();
  }
});

it("lists an out-of-range section with a truncation limitation and refuses open()", async () => {
  const bytes = applePefContainer({
    sections: [
      {
        name: "truncated",
        sectionKind: 0,
        shareKind: 4,
        totalSize: 1024,
        unpackedSize: 1024,
        packedSizeOverride: 1024,
        data: SAMPLE_PPC_CODE,
      },
    ],
  });
  const path = await writePef("truncated-section.pef", bytes);
  const reader = new ApplePefArtifactReader(path, undefined, bytes.length);
  try {
    const { entries, coverage } = await readAll(reader);
    const badSection = entries.find(
      (entry) => entry.path === "sections/0-code-truncated.bin",
    );
    expect(badSection).toBeDefined();
    expect(badSection?.limitations).toEqual([
      expect.stringContaining("extends past"),
    ]);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining("extends past")],
      },
    ]);
    await expect(reader.open(badSection!)).rejects.toMatchObject({
      reason: "unavailable",
    });
  } finally {
    await reader.close();
  }
});

it.each([
  ["appended text", Buffer.from("tail", "ascii")],
  ["zero padding", Buffer.alloc(16)],
])(
  "reports %s after the last section as unknown coverage",
  async (_label, tail) => {
    const container = applePefContainer();
    const bytes = Buffer.concat([container, tail]);
    const path = await writePef("trailing-bytes.pef", bytes);
    const reader = new ApplePefArtifactReader(path);
    try {
      const { coverage } = await readAll(reader);
      expect(coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            `${String(tail.length)} byte(s) outside the PEF header and section data, starting at offset ${String(container.length)}, were not exposed as entries.`,
          ],
        },
      ]);
    } finally {
      await reader.close();
    }
  },
);

it("reports bytes between sections as unknown coverage", async () => {
  const container = applePefContainer();
  const sectionOffsetField = (index: number) => 40 + index * 28 + 20;
  const gapStart =
    container.readUInt32BE(sectionOffsetField(0)) +
    container.readUInt32BE(40 + 16);
  const gap = Buffer.alloc(4096, 0x43);
  const bytes = Buffer.concat([
    container.subarray(0, gapStart),
    gap,
    container.subarray(gapStart),
    Buffer.from("tail", "ascii"),
  ]);
  for (const index of [1, 2])
    bytes.writeUInt32BE(
      container.readUInt32BE(sectionOffsetField(index)) + gap.length,
      sectionOffsetField(index),
    );
  const path = await writePef("interior-gap.pef", bytes);
  const reader = new ApplePefArtifactReader(path);
  try {
    const { entries, coverage } = await readAll(reader);
    expect(entries.map((entry) => entry.path)).toEqual([
      "header.bin",
      "sections/0-code-text.bin",
      "sections/1-constant-const.bin",
      "sections/2-loader.bin",
    ]);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `${String(gap.length + 4)} byte(s) outside the PEF header and section data, starting at offset ${String(gapStart)}, were not exposed as entries.`,
        ],
      },
    ]);
  } finally {
    await reader.close();
  }
});

it("reports conflicting section sizes as unknown coverage while preserving raw sizes", async () => {
  const bytes = applePefContainer({
    sections: [
      {
        name: "short_total",
        sectionKind: 0,
        shareKind: 4,
        totalSize: 1,
        unpackedSize: SAMPLE_PPC_CODE.length,
        data: SAMPLE_PPC_CODE,
      },
      {
        name: "short_unpacked",
        sectionKind: 0,
        shareKind: 4,
        totalSize: SAMPLE_PPC_CODE.length,
        unpackedSize: 1,
        data: SAMPLE_PPC_CODE,
      },
    ],
  });
  const path = await writePef("conflicting-sizes.pef", bytes);
  const reader = new ApplePefArtifactReader(path);
  try {
    const { coverage, metadata } = await readAll(reader);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "PEF section 0 declares totalSize 1 below unpackedSize 8.",
          "PEF section 1 code declares packedSize 8 that differs from unpackedSize 1.",
        ],
      },
    ]);
    expect(metadata?.sections).toMatchObject([
      { index: 0, total_size: 1, unpacked_size: 8, packed_size: 8 },
      { index: 1, total_size: 8, unpacked_size: 1, packed_size: 8 },
    ]);
  } finally {
    await reader.close();
  }
});

it("charges repeated stored sections against the selected expansion allowance", async () => {
  const bytes = applePefContainer({
    sections: [
      { sectionKind: 0, data: Buffer.alloc(32, 0x41) },
      {
        sectionKind: 1,
        data: Buffer.alloc(32, 0x41),
        containerOffsetOverride: 96,
      },
    ],
  });
  const path = await writePef("repeated-sections.pef", bytes);
  const required = 160;
  await expect(
    scanCanonicalArtifactInventory(path, {
      readerLimits: resolveArtifactReaderLimits({
        expanded_bytes: required - 1,
      }),
    }),
  ).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      effective_value: required - 1,
      required_value: required,
    },
  });
  const inventory = await scanCanonicalArtifactInventory(path, {
    readerLimits: resolveArtifactReaderLimits({ expanded_bytes: required }),
  });
  const sections = inventory.occurrences.filter((entry) =>
    entry.logical_path.startsWith("sections/"),
  );
  expect(sections).toHaveLength(2);
  expect(sections.every((entry) => entry.hash_status === "verified")).toBe(
    true,
  );
});
