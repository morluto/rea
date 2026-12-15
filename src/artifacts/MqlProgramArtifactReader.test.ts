import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { mqlProgram } from "../domain/mqlProgram.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { MqlProgramArtifactReader } from "./MqlProgramArtifactReader.js";
import { MQL_PROGRAM_RESOURCE_RECORD_BYTES } from "../domain/mqlProgram.js";

it("inventories an EX5 program and extracts its stored ranges unchanged", async () => {
  const body = Buffer.from("opaque-code-body");
  const payload = Buffer.from("stored-bitmap");
  const path = await createTestTempFile(
    "rea-ex5-",
    "Expert.ex5",
    mqlProgram({ body, resources: [{ name: "res\\Close.bmp", payload }] }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("mql-program");
  expect(snapshot.coverage).toMatchObject({ status: "complete" });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "mql-program",
    program_type: "expert",
    build: 6275,
    resource_count: 1,
  });
  expect(
    snapshot.occurrences.find(
      (row) => row.logical_path === "resources/0000.stored",
    ),
  ).toMatchObject({
    format_metadata: {
      kind: "mql-program-entry",
      role: "resource",
      name: "res\\Close.bmp",
    },
  });

  const directory = await createTestTempDirectory("rea-ex5-extract-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "mql-program",
      outputRoot: join(directory, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    const stored = (path: string) =>
      readFile(join(extracted.output_root, path));
    expect((await stored("body.stored")).equals(body)).toBe(true);
    expect((await stored("resources/0000.stored")).equals(payload)).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it("inventories an EX4 library with its container and program type", async () => {
  const path = await createTestTempFile(
    "rea-ex4-",
    "stdlib.ex4",
    mqlProgram({ container: "ex4", programType: 3 }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("mql-program");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "mql-program",
    container: "ex4",
    program_type: "library",
    body: { offset: 0x2e8 },
  });
});

it("refuses a truncated header with the format and extent", async () => {
  const path = await createTestTempFile(
    "rea-ex5-",
    "Short.ex5",
    mqlProgram().subarray(0, 0x80),
  );
  await expect(scanCanonicalArtifactInventory(path)).rejects.toMatchObject({
    reason: "truncated",
  });
});

it("charges every resource record that shares one payload against expanded_bytes", async () => {
  // Three records name the first 16-byte payload; with the 17-byte body the
  // entries declare 65 readable bytes although the file stores fewer.
  const bytes = mqlProgram({
    resources: ["a", "b", "c"].map((name) => ({
      name,
      payload: Buffer.alloc(16, name),
    })),
  });
  const table = bytes.readUInt32LE(0x18);
  for (const record of [1, 2])
    bytes.writeUInt32LE(0, table + record * MQL_PROGRAM_RESOURCE_RECORD_BYTES);
  const path = await createTestTempFile("rea-ex5-", "Shared.ex5", bytes);

  const admitted = new MqlProgramArtifactReader(path, undefined, 65);
  try {
    expect(await collectEntries(admitted)).toHaveLength(4);
  } finally {
    await admitted.close();
  }
  const refused = new MqlProgramArtifactReader(path, undefined, 64);
  try {
    await expect(collectEntries(refused)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 64,
        required_value: 65,
      },
    });
  } finally {
    await refused.close();
  }
});
