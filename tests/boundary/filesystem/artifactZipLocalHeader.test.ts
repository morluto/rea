import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { artifactIdForContent } from "../../../src/domain/artifactIdentity.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const CONTENTS = "Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n";
const CRC32 = 14;
const COMPRESSED = 18;
const UNCOMPRESSED = 22;

const writeJar = async (
  edit: (archive: Buffer) => void,
  dataDescriptor = false,
) => {
  const path = join(await createTestTempDirectory("rea-zip-local-"), "a.jar");
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    dataDescriptor,
    level: 0,
  });
  await writer.add("META-INF/MANIFEST.MF", new TextReader(CONTENTS));
  await writer.add("app/Main.txt", new TextReader("sibling"));
  const archive = Buffer.from(await writer.close());
  edit(archive);
  await writeFile(path, archive);
  return path;
};

it.each([
  { omitted: "CRC32 and compressed size", fields: [CRC32, COMPRESSED] },
  { omitted: "CRC32", fields: [CRC32] },
  { omitted: "sizes", fields: [COMPRESSED, UNCOMPRESSED] },
])("reads a member whose local header omits $omitted", async ({ fields }) => {
  const path = await writeJar((archive) => {
    for (const field of fields) archive.writeUInt32LE(0, field);
  });
  const { occurrences, coverage, limitations } = await inventoryArtifact(path);
  const digest = createHash("sha256").update(CONTENTS).digest("hex");
  expect(
    occurrences.find(
      ({ logical_path }) => logical_path === "META-INF/MANIFEST.MF",
    ),
  ).toMatchObject({ artifact_id: artifactIdForContent(digest) });
  expect(occurrences.map(({ logical_path }) => logical_path)).toContain(
    "app/Main.txt",
  );
  const unverified = fields.includes(COMPRESSED);
  expect(occurrences[0]?.format_metadata).toMatchObject(
    unverified
      ? { status: "incomplete-directory", multi_release: null }
      : { status: "present", multi_release: true },
  );
  expect(coverage.status).toBe(unverified ? "unknown" : "complete");
  expect(
    limitations.filter((text) => text.includes("payload extents")),
  ).toHaveLength(unverified ? 1 : 0);
});

it.each([
  {
    conflict: "a different CRC32",
    edit: (archive: Buffer) => archive.writeUInt32LE(1, CRC32),
  },
  {
    conflict: "a different size beside an omitted CRC32",
    edit: (archive: Buffer) => {
      archive.writeUInt32LE(0, CRC32);
      archive.writeUInt32LE(CONTENTS.length + 1, UNCOMPRESSED);
    },
  },
  {
    conflict: "a different method beside an omitted CRC32",
    edit: (archive: Buffer) => {
      archive.writeUInt32LE(0, CRC32);
      archive.writeUInt16LE(8, 8);
    },
  },
])("refuses a local header with $conflict", async ({ edit }) => {
  await expect(inventoryArtifact(await writeJar(edit))).rejects.toThrow(
    "ZIP archive is malformed: Ambiguous archive",
  );
});

it("still checks the contents against the central directory CRC32", async () => {
  const path = await writeJar((archive) => {
    archive.writeUInt32LE(0, CRC32);
    archive.write("X", archive.indexOf(CONTENTS));
  });
  await expect(inventoryArtifact(path)).rejects.toThrow("CRC32");
});

it("refuses a data descriptor that disagrees with the central directory", async () => {
  const path = await writeJar((archive) => {
    archive.writeUInt32LE(1, archive.indexOf(CONTENTS) + CONTENTS.length + 4);
  }, true);
  await expect(inventoryArtifact(path)).rejects.toThrow(
    "ZIP archive is malformed: Ambiguous archive",
  );
});
