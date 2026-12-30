import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { buffer } from "node:stream/consumers";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import { closedAfterTest } from "../../support/closedAfterTest.js";

import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { zstandardZipFixture } from "../../fixtures/zipZstandard.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  createSingleEntryZip,
  rewriteZipMemberName,
} from "../../fixtures/zipNames.js";
import { cliTest } from "../../support/cli/cliFixture.js";

import {
  unicodePathExtra,
  zipArchive,
} from "../../../src/domain/desktop/zipArchive.fixture.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { withArtifactClient } from "../../support/artifactClientScope.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../../src/domain/artifactGraph.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { ZipArtifactReader } from "../../../src/resources/index.js";

cliTest(
  "inventories and extracts method-93 Zstandard ZIP bytes through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-zip-zstd-cli-");
    const path = join(root, "method93.zip");
    const content = Buffer.from("Zstandard source evidence: café\n".repeat(7));
    const archive = zstandardZipFixture(content);
    await writeFile(path, archive);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence?.normalized_result,
    );
    expect(inventory.manifest.root_sha256).toBe(
      createHash("sha256").update(archive).digest("hex"),
    );
    expect(inventory.occurrences).toContainEqual(
      expect.objectContaining({
        logical_path: "member.txt",
        hash_status: "verified",
      }),
    );
    expect(inventory.nodes).toContainEqual(
      expect.objectContaining({
        sha256: createHash("sha256").update(content).digest("hex"),
      }),
    );
    const extracted = await cli.run({
      arguments: ["extract-artifact", path, "--json"],
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const extraction = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    try {
      expect(extraction.artifacts).toContainEqual(
        expect.objectContaining({
          relative_path: "member.txt",
          sha256: createHash("sha256").update(content).digest("hex"),
        }),
      );
      expect(
        (await readFile(join(extraction.output_root, "member.txt"))).equals(
          content,
        ),
      ).toBe(true);
      expect((await readFile(path)).equals(archive)).toBe(true);
      expect(extraction.containment_verified).toBe(true);
    } finally {
      await rm(extraction.output_root, { recursive: true, force: true });
    }
  },
);

it("does not publish a method-93 member with an incomplete final frame magic", async () => {
  const root = await createTestTempDirectory("rea-zip-zstd-incomplete-");
  const path = join(root, "method93.zip");
  const outputRoot = join(root, "extracted");
  const content = Buffer.from("first complete text frame\n");
  const second = zstdCompressSync(Buffer.from("second text frame\n"));
  const compressed = Buffer.concat([
    zstdCompressSync(content),
    second.subarray(0, 3),
  ]);
  const archive = zstandardZipFixture(content, { compressed });
  await writeFile(path, archive);

  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  const result = await withArtifactClient(target.value, (client) =>
    client.execute("extract_artifact", { output_root: outputRoot }),
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "malformed",
        format: "zip",
        detail: "ZIP archive is malformed: Invalid compressed data",
      },
    },
  });
  expect(await readdir(root)).toEqual(["method93.zip"]);
  expect((await readFile(path)).equals(archive)).toBe(true);
});

for (const zip64 of [false, true]) {
  cliTest(
    `inspects and extracts an empty ${zip64 ? "Zip64" : "classic ZIP"} without changing its identity`,
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-empty-artifact-extraction-",
      );
      const archive = join(root, "empty.zip");
      const writer = new ZipWriter(new Uint8ArrayWriter(), {
        zip64,
        supportZip64SplitFile: false,
      });
      const bytes = Buffer.from(await writer.close());
      await writeFile(archive, bytes);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const inspected = await cli.run({
        arguments: ["inspect-artifact", archive, "--json"],
      });
      expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
      const inspection = artifactInspectionResultSchema.parse(
        parseEvidence(inspected.json).normalized_result,
      );
      const retained = artifactInventoryResultSchema.parse(
        inspection.substeps[0]?.evidence?.normalized_result,
      );
      expect(retained.manifest).toMatchObject({
        root_sha256: digest,
        root_format: "zip",
      });
      expect(retained.coverage).toEqual({
        scope: "container-entries",
        status: "complete",
      });
      const extracted = await cli.run({
        arguments: ["extract-artifact", archive, "--json"],
      });
      expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
      const extraction = artifactExtractionResultSchema.parse(
        parseEvidence(extracted.json).normalized_result,
      );
      onTestFinished(() =>
        rm(extraction.output_root, { recursive: true, force: true }),
      );
      expect(extraction.manifest).toMatchObject({
        root_sha256: digest,
        root_format: "zip",
      });
      expect(extraction.extraction_manifest).toMatchObject({
        source_manifest_id: extraction.manifest.manifest_id,
        selected_occurrence_ids: [],
      });
      expect(extraction.artifacts).toEqual([]);
      expect(extraction.containment_verified).toBe(true);
      expect(await readdir(extraction.output_root)).toEqual([]);
      expect(Buffer.compare(await readFile(archive), bytes)).toBe(0);
    },
  );
}

const legacyControlNames = [
  ["unflagged UTF-8-looking legacy bytes", Buffer.from("café"), false, "caf├⌐"],
  ["legacy ASCII control", Buffer.from("Icon\r"), false, "Icon\r"],
  [
    "legacy CP437 control",
    Buffer.from([0x82, 0x09, 0x7f, 0x2e, 0x61]),
    false,
    "é\t\u007F.a",
  ],
] as const;

it.each([
  [
    "legacy CP437 mapping",
    Buffer.from([0x82, 0x80, 0x9e, 0xe1, 0xff, 0x2e, 0x74, 0x78, 0x74]),
    false,
    "éÇ₧ß\u00a0.txt",
  ],
  ["unflagged ASCII", Buffer.from("plain.txt"), false, "plain.txt"],
  ...legacyControlNames,
  [
    "EFS with leading U+FEFF",
    Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x62]),
    true,
    "\uFEFFab",
  ],
  [
    "flagged UTF-8 high bytes",
    Buffer.from("한글.txt", "utf8"),
    true,
    "한글.txt",
  ],
] as const)(
  "preserves %s ZIP member names",
  async (_label, rawName, utf8Flag, logicalPath) => {
    const root = await createTestTempDirectory("rea-zip-decoded-name-");
    const path = join(root, "names.zip");
    const placeholderName = `${"x".repeat(rawName.length - 4)}.txt`;
    await writeSingleEntryZip(path, placeholderName);
    const archive = await readFile(path);
    await writeFile(
      path,
      rewriteZipMemberName(archive, placeholderName, rawName, { utf8Flag }),
    );

    const inventory = await inventoryArtifact(path);
    expect(inventory.occurrences).toContainEqual(
      expect.objectContaining({
        logical_path: logicalPath,
        hash_status: "verified",
        limitations:
          !utf8Flag && rawName.some((byte) => byte >= 0x80)
            ? [expect.stringContaining(rawName.toString("hex"))]
            : [],
      }),
    );
  },
);

it
  .skipIf(process.platform === "win32")
  .each([
    ...legacyControlNames,
    [
      "unflagged CP437 high bytes",
      Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x2e, 0x74, 0x78, 0x74]),
      false,
      "╟╤▒█.txt",
    ],
  ] as const)(
  "extracts %s ZIP members under their stored names",
  async (_label, rawName, utf8Flag, logicalPath) => {
    const root = await createTestTempDirectory("rea-zip-extracted-name-");
    const path = join(root, "names.zip");
    const placeholderName = `${"x".repeat(rawName.length - 4)}.txt`;
    await writeSingleEntryZip(path, placeholderName);
    const archive = await readFile(path);
    await writeFile(
      path,
      rewriteZipMemberName(archive, placeholderName, rawName, { utf8Flag }),
    );
    const target = await parseBinaryTarget(path);
    if (!target.ok) throw target.error;

    const output = join(root, "output");
    const result = await withArtifactClient(target.value, (client) =>
      client.execute("extract_artifact", { output_root: output }),
    );
    if (!result.ok) throw result.error;
    const extraction = artifactExtractionResultSchema.parse(
      result.value.result,
    );
    expect(
      extraction.artifacts.map(({ relative_path }) => relative_path),
    ).toEqual([logicalPath]);
    expect(await readdir(output)).toEqual([logicalPath]);
    expect(await readFile(join(output, logicalPath), "utf8")).toBe(
      "member bytes",
    );
  },
);

it("retains original ZIP names when logical paths use NFC or omit current-directory prefixes", async () => {
  const root = await createTestTempDirectory("rea-zip-source-spelling-");
  const path = join(root, "spelling.zip");
  const decomposed = "cafe\u0301.txt";
  await writeOrderedZip(path, [decomposed, "./prefixed.txt", "unchanged.txt"]);
  const inventory = await inventoryArtifact(path);
  const byPath = new Map(
    inventory.occurrences.map((occurrence) => [
      occurrence.logical_path,
      occurrence,
    ]),
  );
  expect(byPath.get("café.txt")).toMatchObject({
    source_path: decomposed,
    hash_status: "verified",
  });
  expect(byPath.get("prefixed.txt")).toMatchObject({
    source_path: "./prefixed.txt",
    hash_status: "verified",
  });
  expect(byPath.get("unchanged.txt")).not.toHaveProperty("source_path");
});

it.each([
  [Buffer.from("café.class"), "caf├⌐.class", "café.class"],
  [Buffer.from("café.class", "latin1"), "cafΘ.class", null],
] as const)(
  "separates the JAR lookup name from the unflagged ZIP path %s",
  async (raw, logicalPath, storedName) => {
    const root = await createTestTempDirectory("rea-jar-stored-name-");
    const path = join(root, "names.jar");
    const name = "x".repeat(raw.length);
    await writeFile(
      path,
      rewriteZipMemberName(zipArchive([{ name, data: "class" }]), name, raw, {
        utf8Flag: false,
      }),
    );
    const inventory = await inventoryArtifact(path);
    expect(inventory.occurrences).toContainEqual(
      expect.objectContaining({
        logical_path: logicalPath,
        format_metadata: { kind: "jar-entry", stored_name: storedName },
        hash_status: "verified",
      }),
    );
  },
);

it("preserves valid Info-ZIP Unicode Path overrides", async () => {
  const root = await createTestTempDirectory("rea-zip-unicode-path-");
  const path = join(root, "unicode-path.zip");
  const rawName = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x2e, 0x74, 0x78, 0x74]);
  await writeFile(
    path,
    zipWithUnicodePath(rawName, unicodePathExtra(rawName, "café.txt")),
  );

  const inventory = await inventoryArtifact(path);
  expect(inventory.occurrences).toContainEqual(
    expect.objectContaining({
      logical_path: "café.txt",
      hash_status: "verified",
      limitations: [],
    }),
  );
});

it("falls back to the stored name and reports bytes when a Unicode Path field CRC is invalid", async () => {
  const root = await createTestTempDirectory(
    "rea-zip-invalid-unicode-extra-crc-",
  );
  const path = join(root, "invalid-unicode-extra-crc.zip");
  const rawName = Buffer.from([0x82, 0x2e, 0x74, 0x78, 0x74]);
  const field = unicodePathExtra(rawName, "café.txt");
  field.writeUInt8(field.readUInt8(5) ^ 1, 5);
  await writeFile(path, zipWithUnicodePath(rawName, field));

  const inventory = await inventoryArtifact(path);
  expect(inventory.occurrences).toContainEqual(
    expect.objectContaining({
      logical_path: "é.txt",
      limitations: [expect.stringMatching(/CP437.*unverified.*822e747874/iu)],
    }),
  );
});

const malformedName = Buffer.from([0xc3, 0x28, 0x2e, 0x74, 0x78]);

it("rejects malformed UTF-8 in flagged ZIP member names", async () => {
  const root = await createTestTempDirectory("rea-zip-invalid-utf8-name-");
  const path = join(root, "invalid-utf8.zip");
  await writeSingleEntryZip(path, "x.txt");
  const archive = await readFile(path);
  await writeFile(
    path,
    rewriteZipMemberName(archive, "x.txt", malformedName, { utf8Flag: true }),
  );

  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "malformed",
    message: "ZIP filename is not valid UTF-8",
  });
});

it("rejects malformed UTF-8 in a CRC-valid Unicode Path extra field", async () => {
  const root = await createTestTempDirectory("rea-zip-invalid-unicode-extra-");
  const path = join(root, "invalid-unicode-extra.zip");
  const rawName = Buffer.from("legacy.txt");
  await writeFile(
    path,
    zipWithUnicodePath(rawName, unicodePathExtra(rawName, malformedName)),
  );

  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "malformed",
    message: "ZIP Unicode Path extra field is not valid UTF-8",
  });
});

it("bounds a requested metadata read without rejecting the underlying valid ZIP", async () => {
  const root = await createTestTempDirectory("rea-zip-metadata-budget-");
  const path = join(root, "large-directory.zip");
  const name = `${"a".repeat(8192)}.class`;
  await writeOrderedZip(path, [name]);
  const bounded = new ZipArtifactReader(path, "zip", {
    maximumMetadataReadBytes: 4096,
  });
  const control = new ZipArtifactReader(path, "zip");
  const collect = async (reader: ZipArtifactReader): Promise<string[]> => {
    const names: string[] = [];
    for await (const entry of reader.entries()) names.push(entry.path);
    return names;
  };
  try {
    await expect(collect(bounded)).rejects.toMatchObject({
      reason: "limit",
      message: expect.stringContaining("4096-byte read budget"),
    });
    await expect(collect(control)).resolves.toEqual([name]);
  } finally {
    await Promise.all([bounded.close(), control.close()]);
  }
});

it("binds ZIP opens to the emitted entry metadata", async () => {
  const root = await createTestTempDirectory("rea-zip-entry-identity-");
  const path = join(root, "entries.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("first.txt", new TextReader("first bytes"));
  await writer.add("second.txt", new TextReader("second bytes"));
  await writeFile(path, await writer.close());

  const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
  const entries = [];
  for await (const entry of reader.entries()) entries.push(entry);
  const first = entries[0];
  const second = entries[1];
  if (first === undefined || second === undefined)
    throw new Error("Expected both ZIP entries");

  const changedMetadata = {
    reason: "integrity",
    integrityCheck: "entry-metadata",
  };
  await expect(
    reader.open({ ...second, adapterKey: "not-inventoried" }),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "foreign-entry",
  });
  await expect(
    reader.open({ ...second, adapterKey: first.adapterKey }),
  ).rejects.toMatchObject(changedMetadata);
  await expect(
    reader.open({ ...second, path: first.path }),
  ).rejects.toMatchObject(changedMetadata);
  await expect(
    reader.open({ ...second, declaredSize: first.declaredSize }),
  ).rejects.toMatchObject(changedMetadata);
  await expect(
    reader.open({
      ...second,
      sourceIdentity: {
        device: 1n,
        inode: 2n,
        size: 3n,
        mode: 4n,
        mtimeNs: 5n,
        ctimeNs: 6n,
      },
    }),
  ).rejects.toMatchObject(changedMetadata);
  const originalKey = second.adapterKey;
  Reflect.set(second, "adapterKey", first.adapterKey);
  await expect(reader.open(second)).rejects.toMatchObject(changedMetadata);
  Reflect.set(second, "adapterKey", originalKey);

  const stream = await reader.open({ ...second });
  expect((await buffer(stream)).toString()).toBe("second bytes");
});

cliTest(
  "retains duplicate ZIP members without replacing their source identities",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-zip-duplicate-identity-");
    const path = join(root, "duplicates.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("x.txt", new TextReader("first bytes\n"), { level: 0 });
    await writer.add("y.txt", new TextReader("later bytes\n"), { level: 0 });
    const bytes = Buffer.from(await writer.close());
    await writeFile(
      path,
      rewriteZipMemberName(bytes, "y.txt", "x.txt", { entryIndex: 1 }),
    );

    const reader = new ZipArtifactReader(path, "zip");
    try {
      const iterator = reader.entries()[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (first.done) throw new Error("Expected the first ZIP member");
      const second = await iterator.next();
      if (second.done) throw new Error("Expected the second ZIP member");
      expect(first.value.path).toBe(second.value.path);
      expect(first.value.adapterKey).not.toBe(second.value.adapterKey);
      expect((await iterator.next()).done).toBe(true);
      for (const [entry, expected] of [
        [first.value, "first bytes\n"],
        [second.value, "later bytes\n"],
      ] as const) {
        expect((await buffer(await reader.open({ ...entry }))).toString()).toBe(
          expected,
        );
      }
    } finally {
      await reader.close();
    }

    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    const inventoryEvidence = inspection.substeps[0]?.evidence;
    if (inventoryEvidence === undefined)
      throw new Error("CLI inspection did not retain ZIP inventory Evidence");
    const cliInventory = artifactInventoryResultSchema.parse(
      inventoryEvidence.normalized_result,
    );
    const duplicateOccurrences = cliInventory.occurrences.filter(
      ({ logical_path }) => logical_path === "x.txt",
    );
    expect(duplicateOccurrences).toHaveLength(2);
    expect(
      new Set(duplicateOccurrences.map(({ occurrence_id }) => occurrence_id))
        .size,
    ).toBe(2);
    expect(
      new Set(duplicateOccurrences.map(({ artifact_id }) => artifact_id)).size,
    ).toBe(2);

    const temporary = join(root, "cli-temporary");
    await mkdir(temporary);
    for (const integrityPolicy of ["fail", "record-and-continue"] as const) {
      const result = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--integrity-policy",
          integrityPolicy,
          "--json",
        ],
        environment: { TMPDIR: temporary, TEMP: temporary, TMP: temporary },
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(1);
      expect(result.json).toMatchObject({
        code: "artifact_operation_failed",
        message: expect.stringContaining(
          'Artifact extraction path collision: "x.txt"',
        ),
        details: { operation: "extract_artifact", reason: "path" },
      });
      expect(result.stdout).not.toContain(
        "integrity_policy=record-and-continue",
      );
      await expect(readdir(temporary)).resolves.toEqual([]);
    }
  },
);

it("can enumerate case-distinct ZIP members again without losing entry identity", async () => {
  const root = await createTestTempDirectory("rea-zip-entry-replay-");
  const path = join(root, "case-distinct.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("x.txt", new TextReader("first bytes\n"), { level: 0 });
  await writer.add("X.txt", new TextReader("later bytes\n"), { level: 0 });
  await writeFile(path, await writer.close());

  const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
  for (let pass = 0; pass < 2; pass++) {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    expect(entries.map(({ path: entryPath }) => entryPath)).toEqual([
      "x.txt",
      "X.txt",
    ]);
    const contents = [];
    for (const entry of entries) {
      contents.push((await buffer(await reader.open({ ...entry }))).toString());
    }
    expect(contents).toEqual(["first bytes\n", "later bytes\n"]);
  }
});

it("rejects overlapping ZIP member data ranges through artifact inventory", async () => {
  const root = await createTestTempDirectory("rea-zip-overlap-");
  const path = join(root, "overlap.zip");
  await writeOrderedZip(path, ["a.txt", "b.txt"]);
  const bytes = await readFile(path);
  const centralDirectorySignature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const first = bytes.indexOf(centralDirectorySignature);
  const second = bytes.indexOf(centralDirectorySignature, first + 4);
  if (first < 0 || second <= first)
    throw new Error("Expected two ZIP central-directory entries");

  const firstLocalOffset = bytes.readUInt32LE(first + 42);
  const secondLocalOffset = bytes.readUInt32LE(second + 42);
  expect(secondLocalOffset).not.toBe(firstLocalOffset);
  bytes.writeUInt32LE(firstLocalOffset, second + 42);
  await writeFile(path, bytes);

  await expectInventoryFailure(
    path,
    "malformed",
    "ZIP archive is malformed: Overlapping entry found",
  );
});

it("preserves encrypted-member and malformed-compression observations", async () => {
  const root = await createTestTempDirectory("rea-zip-integrity-");
  const encryptedPath = join(root, "encrypted.zip");
  const encryptedWriter = new ZipWriter(new Uint8ArrayWriter());
  await encryptedWriter.add("secret.txt", new TextReader("secret bytes"), {
    password: "fixture-password",
  });
  await writeFile(encryptedPath, await encryptedWriter.close());

  const encryptedTarget = await parseBinaryTarget(encryptedPath);
  if (!encryptedTarget.ok) throw encryptedTarget.error;
  const encryptedResult = await withArtifactClient(
    encryptedTarget.value,
    (client) => client.execute("inventory_artifact", {}),
  );
  if (!encryptedResult.ok) throw encryptedResult.error;
  const encryptedInventory = artifactInventoryResultSchema.parse(
    encryptedResult.value.result,
  );
  expect(encryptedInventory.occurrences).toContainEqual(
    expect.objectContaining({
      logical_path: "secret.txt",
      encrypted: true,
      hash_status: "unavailable",
    }),
  );
  const extractionRoot = join(root, "encrypted-output");
  const extraction = await withArtifactClient(encryptedTarget.value, (client) =>
    client.execute("extract_artifact", { output_root: extractionRoot }),
  );
  expect(extraction).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisTargetFailureError",
      failure: {
        detail: expect.stringContaining(
          "Archive entry secret.txt is encrypted",
        ),
      },
    },
  });
  await expect(readFile(extractionRoot)).rejects.toMatchObject({
    code: "ENOENT",
  });

  const corruptPath = join(root, "corrupt-compression.zip");
  const corruptWriter = new ZipWriter(new Uint8ArrayWriter());
  await corruptWriter.add("data.txt", new TextReader("evidence\n".repeat(64)), {
    compressionMethod: 8,
  });
  await writeFile(corruptPath, await corruptWriter.close());
  const bytes = await readFile(corruptPath);
  const localFileHeaderSignature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const localHeader = bytes.indexOf(localFileHeaderSignature);
  if (localHeader < 0) throw new Error("Expected a ZIP local-file header");
  expect(bytes.readUInt16LE(localHeader + 8)).toBe(8);
  const dataOffset =
    localHeader +
    30 +
    bytes.readUInt16LE(localHeader + 26) +
    bytes.readUInt16LE(localHeader + 28);
  bytes[dataOffset] = 0xff;
  await writeFile(corruptPath, bytes);

  await expectInventoryFailure(
    corruptPath,
    "malformed",
    /^ZIP archive is malformed: Invalid (?:compressed data|CRC32)$/u,
  );
});

it.each([
  ["ordinary.zip", "META-INF/MANIFEST.MF"],
  ["alias.jar", "./META-INF/MANIFEST.MF"],
  ["class.jar", "App.class"],
])(
  "keeps CRC failures fatal for %s outside a stored JAR manifest",
  async (filename, name) => {
    const root = await createTestTempDirectory("rea-zip-crc-scope-");
    const path = join(root, filename);
    await writeFile(path, zipArchive([{ name, data: "damaged", crc: 0 }]));
    await expect(
      inventoryArtifact(path, { integrity: "record-and-continue" }),
    ).rejects.toMatchObject({
      reason: "malformed",
      message: "ZIP archive is malformed: Invalid CRC32",
    });
  },
);

it("rejects a stored ZIP member whose payload disagrees with its CRC", async () => {
  const root = await createTestTempDirectory("rea-zip-crc-");
  const path = join(root, "corrupt-crc.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("data.txt", new TextReader("evidence\n"), { level: 0 });
  const bytes = Buffer.from(await writer.close());
  const localHeader = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  if (localHeader < 0) throw new Error("Expected a ZIP local-file header");
  expect(bytes.readUInt16LE(localHeader + 8)).toBe(0);
  const dataOffset =
    localHeader +
    30 +
    bytes.readUInt16LE(localHeader + 26) +
    bytes.readUInt16LE(localHeader + 28);
  const firstByte = bytes[dataOffset];
  if (firstByte === undefined) throw new Error("Expected ZIP member bytes");
  bytes[dataOffset] = firstByte ^ 1;
  await writeFile(path, bytes);
  await expectInventoryFailure(
    path,
    "malformed",
    "ZIP archive is malformed: Invalid CRC32",
  );
});

it.each([
  ["ZIP local file header", 0x04034b50, 30],
  ["ZIP64 EOCD record", 0x06064b50, 56],
] as const)(
  "reports a cut %s as truncated through artifact inventory",
  async (_label, signature, requiredBytes) => {
    const root = await createTestTempDirectory("rea-zip-malformed-");
    const path = join(root, "truncated.zip");
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(signature);
    await writeFile(path, bytes);

    await expectInventoryFailure(path, "truncated", {
      extent: { availableBytes: bytes.length, requiredBytes },
    });
  },
);

it("reports a member with an unsupported compression method as unavailable and keeps its siblings", async () => {
  const root = await createTestTempDirectory("rea-zip-method-");
  const path = join(root, "lzma.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("data.txt", new TextReader("member bytes"), { level: 0 });
  await writer.add("readme.txt", new TextReader("sibling bytes"), {
    level: 0,
  });
  const bytes = Buffer.from(await writer.close());
  const localHeader = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const centralHeader = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  if (localHeader < 0 || centralHeader < 0)
    throw new Error("Expected ZIP local and central headers");
  bytes.writeUInt16LE(14, localHeader + 8);
  bytes.writeUInt16LE(14, centralHeader + 10);
  await writeFile(path, bytes);

  const inventory = await inventoryArtifact(path);
  const limitation =
    "ZIP member compression method 14 is unsupported; no content hash or child artifact was produced.";
  expect(inventory.occurrences).toContainEqual(
    expect.objectContaining({
      logical_path: "data.txt",
      artifact_id: null,
      hash_status: "unavailable",
      limitations: [limitation],
    }),
  );
  expect(inventory.occurrences).toContainEqual(
    expect.objectContaining({
      logical_path: "readme.txt",
      hash_status: "verified",
    }),
  );
  expect(inventory.nodes).toContainEqual(
    expect.objectContaining({
      sha256: createHash("sha256").update("sibling bytes").digest("hex"),
    }),
  );
  expect(inventory.coverage).toEqual({
    scope: "container-entries",
    status: "complete",
  });
});

cliTest(
  "names an unreadable ZIP member and extracts the other files by following the advice",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-zip-unreadable-member-");
    const path = join(root, "mixed.zip");
    const readable = Array.from(
      { length: 40 },
      (_, index) => `file-${String(index)}.txt`,
    ).sort();
    await writeFile(
      path,
      zipArchive([
        ...readable.map((name) => ({ name, data: `bytes of ${name}` })),
        { name: "packed.txt", data: "opaque bytes", method: 12 },
        { name: "sealed.jar", data: "opaque bytes", method: 14 },
      ]),
    );
    const extract = (outputRoot: string, occurrenceIds: readonly string[]) =>
      cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--output-root",
          outputRoot,
          ...occurrenceIds.flatMap((id) => ["--occurrence-id", id]),
          "--json",
        ],
      });
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--detail", "complete", "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const { occurrences } = artifactInventoryResultSchema.parse(
      artifactInspectionResultSchema.parse(
        parseEvidence(inspected.json).normalized_result,
      ).substeps[0]?.evidence?.normalized_result,
    );
    const sealed = occurrences.find(
      ({ logical_path }) => logical_path === "sealed.jar",
    );
    if (sealed === undefined) throw new Error("Expected sealed.jar");

    const refusedRoot = join(root, "refused");
    for (const [selection, name, method] of [
      [[], "packed.txt", "method 12"],
      [[sealed.occurrence_id], "sealed.jar", "method 14"],
    ] as const) {
      const refused = await extract(refusedRoot, selection);
      expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
      const failure = unavailableExtractionSchema.parse(refused.json);
      for (const text of [failure.message, failure.remediation.action]) {
        expect(text).toContain(name);
        expect(text).toContain(method);
        expect(text).toContain("rea inspect-artifact with --detail complete");
        expect(text).toContain("--occurrence-id");
      }
      await expect(readdir(refusedRoot)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }

    const outputRoot = join(root, "extracted");
    const extracted = await extract(
      outputRoot,
      occurrences
        .filter(
          ({ entry_kind, hash_status, logical_path }) =>
            entry_kind === "file" &&
            hash_status !== "unavailable" &&
            logical_path !== ".",
        )
        .map(({ occurrence_id }) => occurrence_id),
    );
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    expect((await readdir(outputRoot)).sort()).toEqual(readable);
    expect(await readFile(join(outputRoot, "file-7.txt"), "utf8")).toBe(
      "bytes of file-7.txt",
    );
  },
);

it("keeps the recovery advice when the unreadable ZIP member has a long multi-line name", async () => {
  const root = await createTestTempDirectory("rea-zip-long-member-name-");
  const path = join(root, "mixed.zip");
  await writeFile(
    path,
    zipArchive([
      { name: "good.txt", data: "readable bytes" },
      {
        name: `first\nsecond${"x".repeat(20_000)}`,
        data: "opaque bytes",
        method: 12,
      },
    ]),
  );
  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  const result = await withArtifactClient(target.value, (client) =>
    client.execute("extract_artifact", { output_root: join(root, "out") }),
  );
  if (result.ok) throw new Error("Expected extraction to be refused");
  const { message } = projectAnalysisError(result.error);
  expect(message).toContain(String.raw`"first\nsecond`);
  expect(message).toContain("method 12");
  expect(message).toContain("inspect_artifact with detail complete");
  expect(message).toContain("occurrence_ids");
  expect(message.length).toBeLessThan(1_000);
});

cliTest(
  "keeps the read failure ahead of a long legacy ZIP name note",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-zip-legacy-failure-");
    const path = join(root, "legacy.zip");
    const raw = Buffer.concat([
      Buffer.of(0x82),
      Buffer.from("x".repeat(235) + ".txt"),
    ]);
    const name = "x".repeat(raw.length);
    const archive = zipArchive([{ name, data: "opaque bytes", method: 14 }]);
    await writeFile(
      path,
      rewriteZipMemberName(archive, name, raw, { utf8Flag: false }),
    );
    const outputRoot = join(root, "out");
    const refused = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--output-root",
        outputRoot,
        "--json",
      ],
    });
    expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
    const failure = unavailableExtractionSchema.parse(refused.json);
    for (const text of [failure.message, failure.remediation.action]) {
      expect(text).toContain("method 14");
      expect(text).toContain("éxxx");
      expect(text.length).toBeLessThan(1000);
    }
    await expect(readdir(outputRoot)).rejects.toMatchObject({ code: "ENOENT" });
    const inventory = await inventoryArtifact(path);
    expect(inventory.occurrences).toContainEqual(
      expect.objectContaining({
        hash_status: "unavailable",
        limitations: [
          expect.stringContaining(raw.toString("hex")),
          expect.stringContaining("method 14"),
        ],
      }),
    );
  },
);

it("does not suggest selecting other files when a ZIP has no readable member", async () => {
  const root = await createTestTempDirectory("rea-zip-no-readable-member-");
  const path = join(root, "packed.zip");
  await writeFile(
    path,
    zipArchive([{ name: "packed.txt", data: "opaque bytes", method: 12 }]),
  );
  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  const result = await withArtifactClient(target.value, (client) =>
    client.execute("extract_artifact", { output_root: join(root, "out") }),
  );
  if (result.ok) throw new Error("Expected extraction to be refused");
  const { message, remediation } = projectAnalysisError(result.error);
  for (const text of [message, remediation.action]) {
    expect(text).toContain("packed.txt");
    expect(text).toContain("method 12");
    expect(text).toContain("No other file at this level");
    expect(text).not.toContain("occurrence_ids");
  }
});

const unavailableExtractionSchema = z.object({
  code: z.literal("artifact_operation_failed"),
  message: z.string(),
  remediation: z.object({ action: z.string() }),
  details: z.object({ reason: z.literal("unavailable") }),
});

const expectInventoryFailure = async (
  path: string,
  kind: "malformed" | "truncated",
  expected:
    | string
    | RegExp
    | { readonly extent: { availableBytes: number; requiredBytes: number } },
): Promise<void> => {
  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  const result = await withArtifactClient(target.value, (client) =>
    client.execute("inventory_artifact", {}),
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind,
        format: "zip",
        ...(typeof expected === "object" && !(expected instanceof RegExp)
          ? expected
          : {
              detail:
                typeof expected === "string"
                  ? expected
                  : expect.stringMatching(expected),
            }),
      },
    },
  });
};

const writeSingleEntryZip = async (
  path: string,
  name: string,
): Promise<void> => {
  await writeFile(path, await createSingleEntryZip(name));
};

const zipWithUnicodePath = (
  rawName: Buffer,
  centralExtra: Uint8Array,
): Buffer => {
  const placeholder = "x".repeat(rawName.length);
  return rewriteZipMemberName(
    zipArchive([{ name: placeholder, data: "member bytes", centralExtra }]),
    placeholder,
    rawName,
    { utf8Flag: false },
  );
};
