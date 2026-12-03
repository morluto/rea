import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { ex5Program } from "../domain/mql5Ex5.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

it("inventories an EX5 program and extracts its stored ranges unchanged", async () => {
  const body = Buffer.from("opaque-code-body");
  const payload = Buffer.from("stored-bitmap");
  const path = await createTestTempFile(
    "rea-ex5-",
    "Expert.ex5",
    ex5Program({ body, resources: [{ name: "res\\Close.bmp", payload }] }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("mql5-ex5");
  expect(snapshot.coverage).toMatchObject({ status: "complete" });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "mql5-ex5",
    program_type: "expert",
    compiler_build: 6275,
    resource_count: 1,
  });
  expect(
    snapshot.occurrences.find(
      (row) => row.logical_path === "resources/0000.stored",
    ),
  ).toMatchObject({
    format_metadata: {
      kind: "mql5-ex5-entry",
      role: "resource",
      name: "res\\Close.bmp",
    },
  });

  const directory = await createTestTempDirectory("rea-ex5-extract-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "mql5-ex5",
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

it("refuses a truncated header with the EX5 format and extent", async () => {
  const path = await createTestTempFile(
    "rea-ex5-",
    "Short.ex5",
    ex5Program().subarray(0, 0x80),
  );
  await expect(scanCanonicalArtifactInventory(path)).rejects.toMatchObject({
    reason: "truncated",
  });
});
