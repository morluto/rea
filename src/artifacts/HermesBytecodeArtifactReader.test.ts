import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { zipArchive } from "../domain/desktop/zipArchive.fixture.js";
import { HERMES_BYTECODE_MAGIC } from "../domain/javascript/hermesBytecode.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { withArtifactResourceScope } from "../../tests/fixtures/artifactResourceScope.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

it("reports a Hermes header cut after its magic as truncated", async () => {
  const path = await createTestTempFile(
    "rea-hermes-short-",
    "short.hbc",
    Buffer.from(HERMES_BYTECODE_MAGIC),
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "hermes-bytecode",
      field: "header",
      offset: 0,
      extent: { availableBytes: 8, requiredBytes: 12 },
    },
  });
});

it.each([1, 2, 3, 4, 5, 6, 7])(
  "reports a Hermes file cut to %i magic bytes as a truncated header",
  async (length) => {
    const path = await createTestTempFile(
      "rea-hermes-cut-magic-",
      "cut.hbc",
      Buffer.from(HERMES_BYTECODE_MAGIC).subarray(0, length),
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "hermes-bytecode",
        detail: `Hermes bytecode header needs its 8-byte magic and 4-byte version; the file holds ${String(length)}`,
        field: "header",
        offset: 0,
        extent: { availableBytes: length, requiredBytes: 12 },
      },
    });
  },
);

it("keeps a longer file that only starts like the Hermes magic unrecognized", async () => {
  const bytes = Buffer.concat([
    Buffer.from(HERMES_BYTECODE_MAGIC).subarray(0, 7),
    Buffer.alloc(5),
  ]);
  const path = await createTestTempFile(
    "rea-hermes-near-magic-",
    "near.hbc",
    bytes,
  );
  const result = await inventoryArtifact(path);
  expect(result.manifest.root_format).toBe("file");
});

it("keeps a complete Hermes prefix at root coverage", async () => {
  const header = Buffer.concat([
    Buffer.from(HERMES_BYTECODE_MAGIC),
    Buffer.alloc(4),
  ]);
  const path = await createTestTempFile(
    "rea-hermes-full-",
    "complete.hbc",
    header,
  );
  const result = await inventoryArtifact(path);
  expect(result.coverage).toEqual({ scope: "root", status: "complete" });
  expect(result.occurrences).toHaveLength(1);
});

it("finds a Hermes bundle in an IPA's nested ZIP after extracting that ZIP", async () => {
  const bundle = Buffer.alloc(12);
  bundle.set(HERMES_BYTECODE_MAGIC);
  bundle.writeUInt32LE(96, 8);
  const nested = zipArchive([{ name: "index.ios.hbc", data: bundle }]);
  const directory = await createTestTempDirectory("rea-hermes-ipa-");
  const ipa = join(directory, "Demo.ipa");
  const nestedPath = "Payload/Demo.app/bundle.zip";
  await writeFile(ipa, zipArchive([{ name: nestedPath, data: nested }]));

  const outer = await inventoryArtifact(ipa);
  expect(outer.coverage).toEqual({
    scope: "container-entries",
    status: "complete",
  });
  expect(outer.nodes.map(({ format }) => format)).not.toContain(
    "hermes-bytecode",
  );
  const selected = outer.occurrences.filter(
    ({ logical_path }) => logical_path === nestedPath,
  );
  expect(selected).toMatchObject([{ artifact_format: "zip" }]);

  const outputRoot = join(directory, "out");
  await withArtifactResourceScope((resourceScope) =>
    extractArtifact({
      inputPath: ipa,
      inputFormat: "ipa",
      outputRoot,
      occurrenceIds: selected.map(({ occurrence_id }) => occurrence_id),
      environment: {},
      integrityPolicy: "fail",
      resourceScope,
    }),
  );
  const extracted = join(outputRoot, nestedPath);
  expect((await readFile(extracted)).equals(nested)).toBe(true);

  const inner = await inventoryArtifact(extracted);
  expect(inner.occurrences).toContainEqual(
    expect.objectContaining({
      logical_path: "index.ios.hbc",
      artifact_format: "hermes-bytecode",
    }),
  );
});
