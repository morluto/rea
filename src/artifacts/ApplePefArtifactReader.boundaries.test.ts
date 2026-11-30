import { expect, it } from "vitest";

import {
  PEF_MAX_LOADER_BYTES,
  PEF_MAX_SECTIONS,
  PEF_SECTION_HEADER_BYTES,
} from "../domain/apple/pef.js";
import { applePefContainer } from "../domain/apple/pef.fixture.js";
import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
} from "../resources/index.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { ApplePefArtifactReader } from "./ApplePefArtifactReader.js";

const read = async (bytes: Buffer) => {
  const reader = new ApplePefArtifactReader(
    await createTestTempFile("rea-pef-boundary-", "fragment.pef", bytes),
  );
  const coverage: ArtifactReaderTraversal[] = [];
  const entries: ArtifactEntry[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      entries.push(entry);
    return {
      entries,
      coverage: coverage[0],
      metadata: reader.formatMetadata(),
    };
  } finally {
    await reader.close();
  }
};

it("refuses non-PEF bytes as malformed", async () => {
  await expect(read(Buffer.from("not-a-pef-file"))).rejects.toMatchObject({
    parseFailure: { kind: "malformed", format: "apple-pef" },
  });
});

it("refuses a container header cut short as truncated", async () => {
  await expect(read(applePefContainer().subarray(0, 20))).rejects.toMatchObject(
    {
      parseFailure: { kind: "truncated", format: "apple-pef" },
    },
  );
});

it("refuses a truncated section header table as truncated", async () => {
  const cut = applePefContainer({
    sections: [],
    sectionCountOverride: 4,
  });
  await expect(read(cut)).rejects.toMatchObject({
    parseFailure: { kind: "truncated", format: "apple-pef" },
  });
});

it("refuses section counts above the fixed section allowance", async () => {
  const excessive = Buffer.concat([
    applePefContainer({
      sections: [],
      sectionCountOverride: PEF_MAX_SECTIONS + 1,
    }),
    Buffer.alloc((PEF_MAX_SECTIONS + 1) * PEF_SECTION_HEADER_BYTES),
  ]);
  await expect(read(excessive)).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    fixedAllowance: {
      name: "The PEF section count allowance",
      limit: PEF_MAX_SECTIONS,
      unit: "sections",
    },
  });
});

it("refuses a loader section larger than the fixed loader read allowance", async () => {
  const oversizedLoader = applePefContainer({
    sections: [
      {
        sectionKind: 4,
        shareKind: 4,
        data: Buffer.alloc(PEF_MAX_LOADER_BYTES + 1),
      },
    ],
  });
  await expect(read(oversizedLoader)).rejects.toMatchObject({
    reason: "limit",
    boundary: "memory",
    fixedAllowance: {
      name: "The PEF loader section read allowance",
      limit: PEF_MAX_LOADER_BYTES,
      unit: "bytes",
    },
  });
});

it("records truncated loader import/export tables as coverage limitations", async () => {
  const truncatedLoader = Buffer.alloc(60);
  truncatedLoader.writeInt32BE(0, 0);
  truncatedLoader.writeUInt32BE(5, 24); // 5 libraries declared, only 4 bytes remain
  truncatedLoader.writeUInt32BE(3, 28); // 3 imported symbols
  truncatedLoader.writeUInt32BE(2, 52); // 2 exported symbols
  const result = await read(
    applePefContainer({
      sections: [{ sectionKind: 4, shareKind: 4, data: truncatedLoader }],
    }),
  );
  expect(result.coverage).toMatchObject({
    status: "unknown",
    limitations: expect.arrayContaining([
      expect.stringContaining("imported library table is truncated"),
      expect.stringContaining("imported symbol table is truncated"),
      expect.stringContaining("export table is truncated"),
    ]),
  });
  expect(result.metadata?.loader).toMatchObject({
    imported_libraries: [],
    omitted_imported_libraries: 5,
    imported_symbols: [],
    omitted_imported_symbols: 3,
    exported_symbols: [],
    omitted_exported_symbols: 2,
  });
});
