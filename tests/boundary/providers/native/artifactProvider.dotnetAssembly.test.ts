import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  dotnetResourcesFile,
  resourceStream,
  resourceString,
} from "../../../fixtures/dotnetResources.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { withArtifactClient } from "../../../support/artifactClientScope.js";
import { parseBinaryTarget } from "../../../../src/application/BinaryTargetResolver.js";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { artifactExtractionExecutionSchema } from "../../../../src/contracts/artifactToolContracts.js";
import { buildManagedPeFixture } from "../../../../src/dotnet/ManagedPe.fixture.js";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
} from "../../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";

const { runProviderAnalysis } = createDirectAnalysis({});

const BAML = Buffer.concat([
  Buffer.of(0x0c, 0, 0, 0),
  Buffer.from("MSBAML", "utf16le"),
]);

const RESOURCE_SET = dotnetResourcesFile({
  "views/mainwindow.baml": resourceStream(BAML),
  "strings/title": resourceString("Listary"),
});

const writeFixture = async (bytes: Buffer, name = "App.dll") => {
  const directory = await createTestTempDirectory("rea-dotnet-assembly-");
  const path = join(directory, name);
  await writeFile(path, bytes);
  return { directory, path };
};

const inspectArtifact = async (path: string) => {
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inspection = artifactInspectionResultSchema.parse(
    evidence.normalized_result,
  );
  const inventory = artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
  return { inspection, inventory };
};

it("inventories embedded manifest resources and keeps the managed probes", async () => {
  const { path } = await writeFixture(
    buildManagedPeFixture({ resourceData: RESOURCE_SET }),
  );
  const { inspection, inventory } = await inspectArtifact(path);
  expect(inspection.subject.root_format).toBe("dotnet-assembly");
  expect(inventory.coverage.status).toBe("complete");
  expect(
    inventory.occurrences.find(
      ({ logical_path }) => logical_path === "Fixture.resources",
    ),
  ).toMatchObject({
    hash_status: "verified",
    declared_size: RESOURCE_SET.length,
    format_metadata: { kind: "dotnet-assembly-resource" },
  });
  const operations = inspection.next_probes.map(({ operation }) => operation);
  expect(operations.slice(0, 2)).toEqual([
    "inspect_managed_artifact",
    "extract_artifact",
  ]);
  expect(operations).toContain("inspect_pe_imports");
  expect(operations.at(-1)).toBe("open_binary");
});

it("extracts an embedded resource set that then inventories as one", async () => {
  const { directory, path } = await writeFixture(
    buildManagedPeFixture({ resourceData: RESOURCE_SET }),
  );
  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  const output = join(directory, "output");
  const result = await withArtifactClient(target.value, (client) =>
    client.execute(
      "extract_artifact",
      artifactExtractionExecutionSchema.parse({ output_root: output }),
    ),
  );
  if (!result.ok) throw result.error;
  expect(
    artifactExtractionResultSchema.parse(result.value.result),
  ).toMatchObject({ output_root: output, containment_verified: true });
  const extracted = join(output, "Fixture.resources");
  expect((await readFile(extracted)).equals(RESOURCE_SET)).toBe(true);

  const nested = await inspectArtifact(extracted);
  expect(nested.inspection.subject.root_format).toBe("dotnet-resources");
  expect(
    nested.inventory.occurrences.map(({ logical_path }) => logical_path),
  ).toEqual(expect.arrayContaining(["views/mainwindow.baml", "strings/title"]));
});

it("keeps a managed image without embedded resources a PE", async () => {
  const bytes = buildManagedPeFixture();
  const cli = bytes.indexOf(Buffer.of(72, 0, 0, 0, 2, 0, 5, 0, 0, 0x21, 0, 0));
  bytes.writeUInt32LE(0, cli + 24);
  bytes.writeUInt32LE(0, cli + 28);
  const { path } = await writeFixture(bytes);
  const { inspection } = await inspectArtifact(path);
  expect(inspection.subject.root_format).toBe("pe");
  expect(inspection.next_probes[0]?.operation).toBe("inspect_managed_artifact");
});

it("inventories flat names that collide as paths and extracts one at a time", async () => {
  const { directory, path } = await writeFixture(
    buildManagedPeFixture({
      resourceData: Buffer.from("fixture"),
      extraResources: [
        { name: "a", data: Buffer.from("parent") },
        { name: "a/b", data: Buffer.from("child") },
      ],
    }),
  );
  const { inventory } = await inspectArtifact(path);
  const child = inventory.occurrences.find(
    ({ logical_path }) => logical_path === "a/b",
  );
  expect(
    inventory.occurrences.some(({ logical_path }) => logical_path === "a"),
  ).toBe(true);
  expect(child).toBeDefined();
  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  const output = join(directory, "output");
  const result = await withArtifactClient(target.value, (client) =>
    client.execute(
      "extract_artifact",
      artifactExtractionExecutionSchema.parse({
        output_root: output,
        occurrence_ids: [child!.occurrence_id],
      }),
    ),
  );
  if (!result.ok) throw result.error;
  expect(await readFile(join(output, "a/b"), "utf8")).toBe("child");
});

it("explains a Resources directory that cannot be located when extracting", async () => {
  const bytes = buildManagedPeFixture();
  const cli = bytes.indexOf(Buffer.of(72, 0, 0, 0, 2, 0, 5, 0, 0, 0x21, 0, 0));
  bytes.writeUInt32LE(0x7fff_0000, cli + 24);
  const { directory, path } = await writeFixture(bytes);
  // Inspection keeps the PE root; managed inspection reports the CLI header.
  expect((await inspectArtifact(path)).inspection.subject.root_format).toBe(
    "pe",
  );
  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  const result = await withArtifactClient(target.value, (client) =>
    client.execute(
      "extract_artifact",
      artifactExtractionExecutionSchema.parse({
        output_root: join(directory, "output"),
      }),
    ),
  );
  expect(result.ok).toBe(false);
  expect(result.ok ? undefined : result.error.message).toContain(
    "The CLI Resources directory cannot be mapped",
  );
});
