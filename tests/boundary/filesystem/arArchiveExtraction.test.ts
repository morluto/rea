import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { arMember } from "../../../src/artifacts/ar.fixture.js";
import { extractArtifact } from "../../../src/artifacts/extraction/ArtifactExtraction.js";
import { AR_MAGIC } from "../../../src/domain/arFormat.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { withArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const extract = (inputPath: string, outputRoot: string) =>
  withArtifactResourceScope((resourceScope) =>
    extractArtifact({
      inputPath,
      inputFormat: "ar",
      outputRoot,
      environment: {},
      integrityPolicy: "fail",
      resourceScope,
    }),
  );

it("preserves ar names containing NRO0 and signed timestamps", async () => {
  const root = await createTestTempDirectory("rea-ar-timestamps-");
  const source = join(root, "library.a");
  const entries = [
    ["member0-NRO0.o", -86_400],
    ["member1.o", -1],
    ["member2.o", 0],
    ["member3.o", 1_700_000_000],
  ] as const;
  const members = entries.map(([name, timestamp]) => {
    const member = arMember(`${name}/`, "stored bytes");
    member.write(String(timestamp).padEnd(12), 16, "ascii");
    return member;
  });
  await writeFile(source, Buffer.concat([AR_MAGIC, ...members]));

  const inventory = await inventoryArtifact(source);
  expect(inventory.coverage.status).toBe("complete");
  expect(
    inventory.occurrences
      .filter(({ format_metadata }) => format_metadata?.kind === "ar-entry")
      .map(({ logical_path, format_metadata }) => [
        logical_path,
        format_metadata?.kind === "ar-entry" ? format_metadata.mtime : null,
      ]),
  ).toEqual(entries);
});

it("refuses extraction of thin Unix ar archives without an output tree", async () => {
  const root = await createTestTempDirectory("rea-thin-ar-extract-");
  const source = join(root, "library.a");
  await writeFile(join(root, "external.o"), "external content");
  await writeFile(
    source,
    Buffer.concat([
      Buffer.from("!<thin>\n"),
      arMember("//", "external.o/\n"),
      arMember("/0", "", 16),
    ]),
  );
  const output = join(root, "output");
  await expect(extract(source, output)).rejects.toMatchObject({
    operation: "extract_artifact",
    failure: { kind: "unsupported", format: "ar" },
  });
  await expect(readdir(output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("inventories and extracts MSVC members recorded under absolute paths", async () => {
  const root = await createTestTempDirectory("rea-msvc-lib-");
  const source = join(root, "absolute-paths.lib");
  await writeFile(
    source,
    Buffer.concat([
      AR_MAGIC,
      arMember("/", "first-linker"),
      arMember("/", "second-linker"),
      arMember(
        "//",
        "C:\\build\\Release\\decode.obj\0C:\\build\\Release\\reflect.obj\0",
      ),
      arMember("/0", "decode bytes"),
      arMember("/28", "reflect bytes"),
    ]),
  );

  const graph = await inventoryArtifact(source);
  expect(graph.coverage.status).toBe("complete");
  expect(
    graph.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [
        row.logical_path,
        row.format_metadata?.kind === "ar-entry"
          ? row.format_metadata.source_path
          : undefined,
      ]),
  ).toEqual([
    ["decode.obj", "C:\\build\\Release\\decode.obj"],
    ["reflect.obj", "C:\\build\\Release\\reflect.obj"],
  ]);

  const output = join(root, "output");
  await extract(source, output);
  expect((await readdir(output)).sort()).toEqual(["decode.obj", "reflect.obj"]);
  expect(await readFile(join(output, "decode.obj"), "utf8")).toBe(
    "decode bytes",
  );
  expect(await readFile(join(output, "reflect.obj"), "utf8")).toBe(
    "reflect bytes",
  );
});

it("keeps reading past an Arm64EC index outside its COFF position", async () => {
  const root = await createTestTempDirectory("rea-coff-ar-");
  const source = join(root, "import.lib");
  await writeFile(
    source,
    Buffer.concat([
      AR_MAGIC,
      arMember("/", "first-linker"),
      arMember("/", "second-linker"),
      arMember("first.obj/", "first"),
      arMember("/<ECSYMBOLS>/", "ec-index"),
      arMember("next.obj/", "next"),
    ]),
  );

  const inventory = await inventoryArtifact(source);
  expect(inventory.coverage.status).toBe("unknown");
  expect(inventory.occurrences.map(({ logical_path }) => logical_path)).toEqual(
    [".", "first.obj", "next.obj"],
  );
  expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
    kind: "ar",
    symbol_tables: 2,
  });
});
