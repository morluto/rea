import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { AsarArtifactReader } from "../../../src/artifacts/AsarArtifactReader.js";
import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
} from "../../../src/resources/ArtifactReader.js";
import { asarHeaderBytes } from "../../fixtures/asarHeader.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const inspectHeader = async (
  name: string,
  header: Record<string, unknown>,
  payload: Buffer,
) => {
  const root = await createTestTempDirectory("rea-asar-invalid-offset-");
  const path = join(root, name);
  await writeFile(
    path,
    Buffer.concat([asarHeaderBytes(JSON.stringify(header)), payload]),
  );
  const reader = new AsarArtifactReader(path);
  try {
    const entries: ArtifactEntry[] = [];
    const coverage: ArtifactReaderTraversal[] = [];
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      entries.push(entry);
    return { entries, coverage };
  } finally {
    await reader.close();
  }
};

it.each([
  ["bogus", { size: 5, offset: "bogus" }],
  ["missing", { size: 5 }],
  ["out-of-range", { size: 5, offset: "999" }],
  ["invalid-size", { size: "five", offset: "0" }],
])(
  "reports an entry limitation and unknown coverage for a packed member with %s metadata",
  async (label, ghost) => {
    const { entries, coverage } = await inspectHeader(
      `${label}.asar`,
      {
        files: {
          "good.txt": { size: 4, offset: "0" },
          "ghost.txt": ghost,
        },
      },
      Buffer.from("GOOD"),
    );
    const ghostEntry = entries.find((entry) => entry.path === "ghost.txt");
    expect(ghostEntry?.limitations.length).toBeGreaterThan(0);
    expect(coverage).toHaveLength(1);
    expect(coverage[0]?.status).toBe("unknown");
    expect(coverage[0]?.limitations.some((line) => line.includes("packed ASAR member"))).toBe(true);
  },
);

it("keeps unpacked members without a packed offset complete", async () => {
  const { entries, coverage } = await inspectHeader(
    "unpacked.asar",
    {
      files: {
        "good.txt": { size: 4, offset: "0" },
        "addon.node": { size: 12, unpacked: true },
      },
    },
    Buffer.from("GOOD"),
  );
  const unpacked = entries.find((entry) => entry.path === "addon.node");
  expect(unpacked?.limitations).toEqual([]);
  expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
});
