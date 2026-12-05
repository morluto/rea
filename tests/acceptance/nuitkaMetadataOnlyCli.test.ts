/** Public CLI acceptance for metadata-only Nuitka targets:
 * a synthetic module-shaped shared library (PE with the COFF DLL
 * characteristic, ELF ET_DYN) carrying a verifiable constants blob inspects
 * as `compile_mode="module"`, an executable carrier inspects as
 * `accelerated`, extraction is explicitly refused with the compile mode in
 * the message, and a legacy resource-3 blob whose chunk stream cannot be
 * decoded keeps `module_listing="unknown"`. Metadata-only targets are
 * never classified `onefile`/`standalone`.
 *
 * Synthetic fixtures prove reader boundary behavior only,
 * not that real Nuitka accepts these products.
 */
import { expect } from "vitest";
import { z } from "zod";

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  bytecodeChunkPart,
  constantsBlobWithHeader,
  headerlessIncbinRegion,
  elfRoDataCarrier,
  peRdataCarrier,
  peResource3Carrier,
  NUITKA_BYTECODE_CHUNK_NAME,
} from "../../src/artifacts/nuitka/Nuitka.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const PE_COFF_DLL_CHARACTERISTIC = 0x2000;

/** peResourceFixture builds a plain EXE image; a module-shaped .pyd needs
 * the COFF IMAGE_FILE_DLL characteristic flipped on in place. */
const withPeDllCharacteristic = (bytes: Buffer): Buffer => {
  const peOffset = bytes.readUInt32LE(60);
  const characteristics = bytes.readUInt16LE(peOffset + 22);
  bytes.writeUInt16LE(
    characteristics | PE_COFF_DLL_CHARACTERISTIC,
    peOffset + 22,
  );
  return bytes;
};

const inspectInventory = async (cli: TestCli, path: string) => {
  const reply = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
  });
  expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(reply.json).normalized_result,
  );
  const inventory = artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
  return { inspection, inventory };
};

const rootMetadata = (
  inventory: Awaited<ReturnType<typeof inspectInventory>>["inventory"],
): Extract<
  z.infer<
    typeof artifactInventoryResultSchema
  >["occurrences"][number]["format_metadata"],
  { kind: "nuitka" }
> => {
  const row = inventory.occurrences.find((entry) => entry.logical_path === ".");
  if (row?.format_metadata?.kind !== "nuitka")
    throw new Error("Missing nuitka root metadata");
  return row.format_metadata;
};

const blobRegion = () =>
  headerlessIncbinRegion([
    { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
  ]);

cliTest(
  "inspects a PE module (.pyd shape) with a verifiable constants blob as module and refuses extraction",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-metadata-pe-");
    const { bytes } = peRdataCarrier(
      blobRegion(),
      {},
      {
        coffCharacteristics: PE_COFF_DLL_CHARACTERISTIC,
      },
    );
    const path = join(root, "module.pyd");
    await writeFile(path, bytes);

    const { inventory } = await inspectInventory(cli, path);
    expect(inventory.manifest.root_format).toBe("nuitka");
    const metadata = rootMetadata(inventory);
    expect(metadata).toMatchObject({
      layout_family: null,
      compile_mode: "module",
      payload_size: null,
      payload_offset: null,
      evidence_source: "module-metadata",
    });
    expect(
      inventory.occurrences.filter(
        (row) => row.format_metadata?.kind === "nuitka-entry",
      ),
    ).toEqual([]);

    const reply = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        join(root, "out"),
        "--json",
      ],
    });
    expect(reply.exitCode).toBe(1);
    expect(reply.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
    });
    expect(JSON.stringify(reply.json)).toContain("metadata-only module");
    expect(await readdirSafe(root)).not.toContain("out");
  },
);

cliTest(
  "inspects an ELF executable carrier with module metadata as accelerated and refuses extraction",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-metadata-elf-");
    const { bytes } = elfRoDataCarrier(blobRegion());
    const path = join(root, "app");
    await writeFile(path, bytes);

    const { inventory } = await inspectInventory(cli, path);
    expect(rootMetadata(inventory)).toMatchObject({
      compile_mode: "accelerated",
      payload_size: null,
    });

    const reply = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        join(root, "out"),
        "--json",
      ],
    });
    expect(reply.exitCode).toBe(1);
    expect(JSON.stringify(reply.json)).toContain("metadata-only accelerated");
  },
);

cliTest(
  "keeps module_listing unknown for a legacy resource-3 blob whose chunk stream cannot be decoded",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-metadata-legacy-");
    const brokenBody = Buffer.concat([
      Buffer.from(`${NUITKA_BYTECODE_CHUNK_NAME}\0`, "binary"),
      Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x2e, 0x00]),
    ]);
    const bytes = withPeDllCharacteristic(
      peResource3Carrier(constantsBlobWithHeader(brokenBody)),
    );
    const path = join(root, "module.pyd");
    await writeFile(path, bytes);

    const { inventory } = await inspectInventory(cli, path);
    expect(rootMetadata(inventory)).toMatchObject({
      compile_mode: "module",
    });
    expect(inventory.nuitka).toBeDefined();
    expect(inventory.nuitka?.module_listing.status).toBe("unknown");
    expect(inventory.nuitka?.modules).toEqual([]);
  },
);

cliTest(
  "publishes a real-shaped headerless blob with an unknown code-object count and no zero-module completeness",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-metadata-shaped-");
    // Real record framing around a value byte outside the 4.3.5 table,
    // followed by the carrier's zero fill: the shape of a product whose
    // constants stop decoding mid-chunk.
    const opaque = Buffer.from([0x3f]);
    const { bytes } = elfRoDataCarrier(
      headerlessIncbinRegion(
        [
          {
            name: NUITKA_BYTECODE_CHUNK_NAME,
            part: bytecodeChunkPart(1, opaque),
          },
          { name: "", part: bytecodeChunkPart(1, opaque) },
          { name: "__main__", part: bytecodeChunkPart(1, opaque) },
        ],
        { trailingCarrier: Buffer.alloc(9, 0) },
      ),
    );
    const path = join(root, "app");
    await writeFile(path, bytes);

    const { inventory } = await inspectInventory(cli, path);
    const nuitka = inventory.nuitka;
    expect(nuitka?.constants_blob?.bytecode_chunk).toMatchObject({
      present: true,
      code_object_count: null,
    });
    expect(nuitka?.module_listing).toMatchObject({
      status: "complete",
      examined_count: 1,
    });
    expect(nuitka?.constant_decoding).toMatchObject({
      status: "partial",
      undecoded_count: 1,
    });
    expect(nuitka?.modules.map((module) => module.module_name)).toEqual([
      "__main__",
    ]);
  },
);

const readdirSafe = async (path: string): Promise<string[]> => {
  const { readdir } = await import("node:fs/promises");
  return readdir(path);
};
