import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { scanCanonicalArtifactInventory } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { compareArtifacts } from "../../../src/domain/artifactComparison.js";
import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
} from "../../../src/domain/artifactGraph.js";
import {
  artifactGraphDigest,
  artifactManifestId,
} from "../../../src/domain/artifactIdentity.js";
import { createEvidence } from "../../../src/domain/evidence.js";

const SECTOR = 512;
const END = 0xffff_fffe;
const FREE = 0xffff_ffff;

interface FixtureEntry {
  readonly name: string;
  /** A declared type byte; values past the defined ones are modeled records. */
  readonly type: number;
  readonly start: number;
  readonly size: number;
  readonly left?: number;
  readonly right?: number;
  readonly child?: number;
}

/** A minimal version-3 compound file: header, one FAT sector, one directory sector. */
const compoundFile = (entries: readonly FixtureEntry[]): Buffer => {
  const fat = [END, END, END, END];
  const totalSectors = 10;
  const file = Buffer.alloc((totalSectors + 1) * SECTOR);
  Buffer.from("d0cf11e0a1b11ae1", "hex").copy(file, 0);
  file.writeUInt16LE(0x003e, 0x18);
  file.writeUInt16LE(3, 0x1a);
  file.writeUInt16LE(0xfffe, 0x1c);
  file.writeUInt16LE(9, 0x1e);
  file.writeUInt16LE(6, 0x20);
  file.writeUInt32LE(1, 0x2c);
  file.writeUInt32LE(1, 0x30);
  file.writeUInt32LE(4096, 0x38);
  file.writeUInt32LE(END, 0x3c);
  file.writeUInt32LE(0, 0x40);
  file.writeUInt32LE(END, 0x44);
  file.writeUInt32LE(0, 0x48);
  for (let index = 0; index < 109; index += 1)
    file.writeUInt32LE(index === 0 ? 0 : FREE, 0x4c + index * 4);
  // Sector 0 holds the FAT, sector 1 the directory stream.
  for (let index = 0; index < 128; index += 1)
    file.writeUInt32LE(fat[index] ?? FREE, SECTOR + index * 4);
  entries.forEach((entry, index) => {
    const base = 2 * SECTOR + index * 128;
    const name = Buffer.from(`${entry.name}\0`, "utf16le");
    name.copy(file, base);
    file.writeUInt16LE(name.length, base + 0x40);
    file.writeUInt8(entry.type, base + 0x42);
    file.writeUInt32LE(entry.left ?? FREE, base + 0x44);
    file.writeUInt32LE(entry.right ?? FREE, base + 0x48);
    file.writeUInt32LE(entry.child ?? FREE, base + 0x4c);
    file.writeUInt32LE(entry.start, base + 0x74);
    file.writeBigUInt64LE(BigInt(entry.size), base + 0x78);
  });
  return file;
};

const rootWith = (
  child: number | undefined,
  extra: readonly FixtureEntry[],
): readonly FixtureEntry[] => [
  {
    name: "Root Entry",
    type: 5,
    start: END,
    size: 0,
    ...(child === undefined ? {} : { child }),
  },
  ...extra,
];

const observe = (inventory: ArtifactInventoryResult) => {
  const graph = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences: inventory.occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrity_contradictions,
  });
  return createEvidence(
    {
      path: "jump-list",
      sha256: inventory.manifest.root_sha256,
      format: inventory.manifest.root_format,
    },
    { id: "rea-artifact", name: "REA artifact graph", version: "1" },
    {
      operation: "inventory_artifact",
      parameters: {},
      result: {
        ...inventory,
        manifest: {
          ...inventory.manifest,
          graph_sha256: graph,
          manifest_id: artifactManifestId(
            inventory.manifest.root_artifact_id,
            graph,
          ),
        },
      },
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
};

// A mini-stream-sized member keeps its declared size only in format_metadata:
// its bytes are not resolved, so it has no content node to compare.
const MINI_PATH = "Nested/inner";
const readBaseline = async () => {
  const directory = await createTestTempDirectory("rea-cfb-comparison-");
  const path = join(directory, "sample.automaticDestinations-ms");
  await writeFile(
    path,
    compoundFile(
      rootWith(1, [
        { name: "Nested", type: 1, start: 0, size: 0, child: 2 },
        { name: "inner", type: 2, start: 3, size: 3 },
      ]),
    ),
  );
  const inventory = artifactInventoryResultSchema.parse(
    await scanCanonicalArtifactInventory(path),
  );
  return { inventory, left: observe(inventory) };
};

let baseline: Awaited<ReturnType<typeof readBaseline>> | undefined;

const copyWithMiniStream = async () => {
  const { inventory, left } = (baseline ??= await readBaseline());
  const right = structuredClone(inventory);
  const occurrence = right.occurrences.find(
    (item) => item.logical_path === MINI_PATH,
  );
  const metadata = occurrence?.format_metadata;
  if (occurrence === undefined || metadata?.kind !== "compound-file-entry")
    throw new Error("Missing compound-file mini stream fixture");
  return { left, right, occurrence, metadata };
};

it("compares a mini stream's declared size, which has no content node", async () => {
  const { left, right, occurrence, metadata } = await copyWithMiniStream();
  expect(occurrence.entry_kind).toBe("metadata");
  expect(metadata.storage).toBe("mini");
  expect(metadata.stream_size).toBe(3);
  metadata.stream_size = 4;
  expect(compareArtifacts(left, observe(right)).changes).toEqual([
    expect.objectContaining({
      logical_path: MINI_PATH,
      classification: "changed",
      dimensions: ["metadata"],
    }),
  ]);
});

it("leaves an unchanged mini stream unclassified", async () => {
  const { left, right } = await copyWithMiniStream();
  expect(compareArtifacts(left, observe(right)).changes).toEqual([]);
});

it("keeps an unrepresentable declared size unknown, not changed", async () => {
  const { left, right, metadata } = await copyWithMiniStream();
  metadata.stream_size = null;
  const change = compareArtifacts(left, observe(right)).changes.find(
    (item) => item.logical_path === MINI_PATH,
  );
  expect(change).toMatchObject({
    classification: "unknown",
    dimensions: ["availability"],
  });
});

it("keeps an undefined-type record under its listed storage", async () => {
  // Entry 2 declares a type byte no format defines, placed as a child of the
  // Nested storage. It owns no child tree, but where the tree lists it is still
  // a source fact: the inventory must not reattach it to the carrier.
  const directory = await createTestTempDirectory("rea-cfb-parent-");
  const path = join(directory, "sample.automaticDestinations-ms");
  await writeFile(
    path,
    compoundFile(
      rootWith(1, [
        { name: "Nested", type: 1, start: 0, size: 0, child: 2 },
        { name: "mystery", type: 9, start: END, size: 0 },
      ]),
    ),
  );
  const inventory = artifactInventoryResultSchema.parse(
    await scanCanonicalArtifactInventory(path),
  );
  const nested = inventory.occurrences.find(
    (occurrence) => occurrence.logical_path === "Nested",
  );
  const mystery = inventory.occurrences.find(
    (occurrence) => occurrence.logical_path === "Nested/mystery",
  );
  expect(nested).toBeDefined();
  expect(mystery).toBeDefined();
  expect(mystery?.parent_occurrence_id).not.toBeNull();
  expect(mystery?.parent_occurrence_id).toBe(nested?.occurrence_id);
});
