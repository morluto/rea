import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TextReader,
  Uint8ArrayWriter,
  ZipWriter,
  type ZipWriterConstructorOptions,
} from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { extractArtifact } from "../../../src/artifacts/extraction/ArtifactExtraction.js";
import { compareArtifacts } from "../../../src/domain/artifactComparison.js";
import type { ArtifactInventoryResult } from "../../../src/domain/artifactGraph.js";
import { artifactInventorySubject } from "../../../src/domain/artifactInventoryEvidence.js";
import { bufferByteSource } from "../../../src/domain/byteSource.js";
import { zipArchive } from "../../../src/domain/desktop/zipArchive.fixture.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { inspectNugetNupkgInputSchema } from "../../../src/domain/nuget/nupkg.js";
import { ZIP_NON_ENTRY_LIMITATION } from "../../../src/domain/zipPackageFormat.js";
import { parseNugetNupkg } from "../../../src/nuget/NugetNupkgParser.js";
import {
  artifactOccurrenceAt,
  fixtureArtifact,
} from "../../fixtures/artifactEvidence.js";
import {
  inventoryArtifact,
  withArtifactResourceScope,
} from "../../fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../fixtures/temporaryDirectory.js";
import { zipSymlinkMetadataFixture } from "../../fixtures/zipSymlinkMetadata.js";
import { sha256 } from "../../support/sha256.js";

const zipOf = async (
  members: Readonly<Record<string, string | null>>,
  options?: ZipWriterConstructorOptions,
) => {
  const writer = new ZipWriter(new Uint8ArrayWriter(), options);
  for (const [name, content] of Object.entries(members))
    await (content === null
      ? writer.add(name, undefined, { directory: true })
      : writer.add(name, new TextReader(content)));
  return Buffer.from(await writer.close());
};

const store = (bytes: Uint8Array, name = "archive.zip") =>
  createTestTempFile("rea-zip-contents-", name, bytes);

const extract = async (
  inputPath: string,
  integrityPolicy: "fail" | "record-and-continue" = "fail",
  environment: NodeJS.ProcessEnv = {},
) => {
  const outputRoot = join(await createTestTempDirectory("rea-zip-out-"), "out");
  const result = await withArtifactResourceScope((resourceScope) =>
    extractArtifact({
      inputPath,
      inputFormat: "zip",
      outputRoot,
      environment,
      integrityPolicy,
      resourceScope,
    }),
  );
  const files: Record<string, string> = {};
  for (const { relative_path } of result.artifacts)
    files[relative_path] = await readFile(
      join(outputRoot, relative_path),
      "utf8",
    );
  return { result, files };
};

const evidenceOf = (path: string, inventory: ArtifactInventoryResult) =>
  createEvidence(
    artifactInventorySubject(path, inventory),
    { id: "rea-artifact-graph", name: "REA artifact graph", version: "1" },
    { operation: "inventory_artifact", parameters: {}, result: inventory },
  );

const hidden = { name: "hidden.txt", data: "secret", method: 0 };
const claimed = 30 + Buffer.byteLength(hidden.name) + hidden.data.length;

it.each([
  { claim: "directory size", name: "dir/", flags: 0 },
  { claim: "directory descriptor", name: "dir/", flags: 0x8 },
  { claim: "encrypted member size", name: "encrypted.bin", flags: 1 },
])("keeps an unverified ZIP $claim unknown", async ({ name, flags }) => {
  const bytes = zipArchive([
    { name, flags, method: 0, centralCompressedSize: claimed },
    { ...hidden, listed: false },
  ]);
  const path = await store(bytes);
  const inventory = await inventoryArtifact(path);
  expect(inventory.coverage.status).toBe("unknown");
  expect(inventory.occurrences.map((item) => item.logical_path)).not.toContain(
    hidden.name,
  );
  expect(inventory.manifest.root_sha256).toBe(sha256(bytes));
  expect((await readFile(path)).equals(bytes)).toBe(true);
});

it("keeps a member omitted under a directory claim unknown in comparison and extraction", async () => {
  const path = await store(
    zipArchive([
      { name: "dir/", method: 0, centralCompressedSize: claimed },
      { ...hidden, listed: false },
    ]),
  );
  const seedPath = await store(
    zipArchive([{ name: "dir/", method: 0 }, hidden]),
  );
  const seed = await inventoryArtifact(seedPath);
  expect(seed.coverage.status).toBe("complete");
  expect(artifactOccurrenceAt(seed, hidden.name).entry_kind).toBe("file");
  const { changes } = compareArtifacts(
    evidenceOf(seedPath, seed),
    evidenceOf(path, await inventoryArtifact(path)),
  );
  expect(
    changes.find((change) => change.logical_path === hidden.name)
      ?.classification,
  ).toBe("unknown");
  expect((await extract(path)).result.coverage.status).toBe("unknown");
});

it("keeps NuGet listing coverage unknown when a directory claim covers an omitted member", async () => {
  const library = {
    name: "lib/hidden.dll",
    data: "unlisted library",
    method: 0,
    listed: false,
  };
  const bytes = zipArchive([
    {
      name: "demo.nuspec",
      method: 0,
      data: "<package><metadata><id>Demo</id><version>1.0</version></metadata></package>",
    },
    {
      name: "dir/",
      method: 0,
      centralCompressedSize:
        30 + Buffer.byteLength(library.name) + library.data.length,
    },
    library,
  ]);
  const input = inspectNugetNupkgInputSchema.parse({ path: "/demo.nupkg" });
  const report = await parseNugetNupkg(
    bufferByteSource(bytes),
    fixtureArtifact(input.path, bytes),
    input,
  );
  expect(report.coverage.status).toBe("unknown");
  expect(report.contents.map((entry) => entry.path)).not.toContain(
    library.name,
  );
});

it("inventories and extracts members with repeated current-directory prefixes", async () => {
  const path = await store(
    await zipOf({
      "./": null,
      "././nested/": null,
      "plain/": null,
      "././nested/data.txt": "retained bytes",
    }),
  );
  const inventory = await inventoryArtifact(path);
  expect(artifactOccurrenceAt(inventory, "plain")).toMatchObject({
    source_path: "plain/",
    entry_kind: "directory",
  });
  expect(artifactOccurrenceAt(inventory, "nested/data.txt")).toMatchObject({
    source_path: "././nested/data.txt",
    limitations: [],
  });
  expect(inventory.limitations).toContainEqual(
    expect.stringContaining(
      '2 ZIP member name(s) have empty or "." folder segments, such as a leading ./, omitted',
    ),
  );
  expect(
    inventory.occurrences.map(({ logical_path }) => logical_path),
  ).not.toContain("");
  expect((await extract(path)).files).toEqual({
    "nested/data.txt": "retained bytes",
  });
});

it("treats a ZIP containing only root directory markers as empty", async () => {
  const path = await store(
    await zipOf({ "./": null, "././": null, "/": null }),
  );
  const inventory = await inventoryArtifact(path);
  expect(inventory.occurrences).toMatchObject([
    {
      logical_path: ".",
      artifact_id: inventory.manifest.root_artifact_id,
      artifact_format: "zip",
      entry_kind: "file",
      hash_status: "verified",
    },
  ]);
  expect((await extract(path)).result.artifacts).toEqual([]);
});

it("extracts a ZIP that uses backslashes as folder separators into folders", async () => {
  const path = await store(
    await zipOf(
      { "sub\\dir\\data.txt": "retained bytes" },
      { msDosCompatible: true, versionMadeBy: 20 },
    ),
  );
  expect((await extract(path)).files).toEqual({
    "sub/dir/data.txt": "retained bytes",
  });
});

it.each([false, true])(
  "inventories and extracts a ZIP after an inert script stub (Zip64: %s)",
  async (zip64) => {
    const members = { "a.txt": "hello world\n", "d/b.txt": "x\n" };
    const original = Buffer.concat([
      Buffer.from("#!/bin/sh\nexit 0\n"),
      await zipOf(members, { zip64, supportZip64SplitFile: false }),
    ]);
    const path = await store(original, "installer.sh");
    const inventory = await inventoryArtifact(path);
    expect(inventory.manifest).toMatchObject({
      root_format: "zip",
      root_sha256: sha256(original),
    });
    expect(
      inventory.occurrences
        .filter(({ entry_kind }) => entry_kind === "file")
        .map(({ logical_path, hash_status }) => [logical_path, hash_status]),
    ).toEqual([
      [".", "verified"],
      ["a.txt", "verified"],
      ["d/b.txt", "verified"],
    ]);
    expect(inventory.limitations).toContain(ZIP_NON_ENTRY_LIMITATION);
    expect(inventory.coverage.status).toBe("unknown");
    expect((await extract(path)).files).toEqual(members);
    expect((await readFile(path)).equals(original)).toBe(true);
  },
);

it("keeps NFC-colliding members distinct and refuses to extract them under either policy", async () => {
  const path = await store(
    await zipOf({ "café.txt": "NFC bytes", "cafe\u0301.txt": "NFD bytes" }),
  );
  const inventory = await inventoryArtifact(path);
  const collisions = inventory.occurrences.filter(
    ({ logical_path }) => logical_path === "café.txt",
  );
  expect(collisions).toHaveLength(2);
  expect(
    new Set(collisions.map(({ occurrence_id }) => occurrence_id)).size,
  ).toBe(2);
  expect(
    collisions
      .map(
        ({ artifact_id }) =>
          inventory.nodes.find((node) => node.artifact_id === artifact_id)
            ?.sha256,
      )
      .sort(),
  ).toEqual(["NFC bytes", "NFD bytes"].map((bytes) => sha256(bytes)).sort());
  const temporary = join(
    await createTestTempDirectory("rea-zip-collision-"),
    "temporary",
  );
  await mkdir(temporary);
  for (const policy of ["fail", "record-and-continue"] as const) {
    await expect(
      extract(path, policy, {
        TMPDIR: temporary,
        TEMP: temporary,
        TMP: temporary,
      }),
    ).rejects.toMatchObject({
      reason: "path",
      message: expect.stringContaining(
        'Artifact extraction path collision: "café.txt"',
      ),
    });
    expect(await readdir(temporary)).toEqual([]);
  }
});

it("extracts one decomposed ZIP name and distinct names with their exact bytes", async () => {
  const path = await store(
    await zipOf({
      "cafe\u0301.txt": "decomposed bytes",
      "other.txt": "distinct bytes",
    }),
  );
  expect((await extract(path)).files).toEqual({
    "café.txt": "decomposed bytes",
    "other.txt": "distinct bytes",
  });
});

it("reports ZIP symlinks from type bits when Unix permission bits are absent", async () => {
  const inventory = await inventoryArtifact(
    await store(await zipSymlinkMetadataFixture()),
  );
  expect(artifactOccurrenceAt(inventory, "target.txt").entry_kind).toBe("file");
  for (const path of ["type-only-link", "permissions-link"])
    expect(artifactOccurrenceAt(inventory, path)).toMatchObject({
      entry_kind: "symlink",
      limitations: expect.arrayContaining([
        "Archive symlink target was not read.",
      ]),
    });
});
