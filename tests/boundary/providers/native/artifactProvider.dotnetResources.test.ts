import {
  parseArtifactInspectionEvidence,
  parseArtifactInventorySubstep,
} from "../../../support/parseArtifactInspectionEvidence.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  dotnetResourcesFile,
  resourceDateTime,
  resourceInt32,
  resourceSerialized,
  resourceStream,
  resourceString,
} from "../../../fixtures/dotnetResources.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { withArtifactClient } from "../../../support/artifactClientScope.js";
import { parseBinaryTarget } from "../../../../src/application/BinaryTargetResolver.js";
import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { artifactExtractionExecutionSchema } from "../../../../src/contracts/artifactToolContracts.js";
import { artifactExtractionResultSchema } from "../../../../src/domain/artifactGraph.js";

const { runProviderAnalysis } = createDirectAnalysis({});

it.each([
  ["Int32", resourceInt32(42), "unknown", "partial"],
  [
    "serialized",
    resourceSerialized("Contoso.Point", Buffer.from("DATA")),
    "complete",
    "complete-within-substeps",
  ],
] as const)(
  "preserves %s byte coverage through artifact inspection",
  async (_name, value, status, inspectionStatus) => {
    const directory = await createTestTempDirectory(
      "rea-dotnet-resources-gap-",
    );
    const path = join(directory, "Values.resources");
    const original = dotnetResourcesFile({ a: value });
    await writeFile(path, Buffer.concat([original, Buffer.from("HIDDEN")]));
    const inspection = parseArtifactInspectionEvidence(
      await runProviderAnalysis(path, "inspect_artifact", {}).then(
        projectCliAnalysisResult,
      ),
    );
    const inventory = parseArtifactInventorySubstep(inspection);
    expect(inventory.coverage.status).toBe(status);
    expect(inspection.coverage.status).toBe(inspectionStatus);
    expect(inventory.occurrences).toHaveLength(2);
    expect(
      inventory.occurrences.find(({ logical_path }) => logical_path === "a"),
    ).toMatchObject({
      hash_status: "verified",
      declared_size: status === "complete" ? 10 : 4,
    });
    if (status === "unknown")
      expect(inventory.limitations).toContain(
        `6 byte(s) in 1 range(s), the first at offset ${String(original.length)}, lie outside every resource value encoding and were not exposed as entries.`,
      );
  },
);

const BAML = Buffer.concat([
  Buffer.of(0x0c, 0, 0, 0),
  Buffer.from("MSBAML", "utf16le"),
]);

const writeResourceSet = async (name = "App.g.resources") => {
  const directory = await createTestTempDirectory("rea-dotnet-resources-");
  const path = join(directory, name);
  await writeFile(
    path,
    dotnetResourcesFile({
      "views/mainwindow.baml": resourceStream(BAML),
      "strings/title": resourceString("Listary"),
      count: resourceInt32(3),
      layout: resourceSerialized("Contoso.Layout, Contoso", Buffer.of(1, 2)),
    }),
  );
  return { directory, path };
};

it("opens a .NET resource set as an archive target", async () => {
  const { path } = await writeResourceSet();
  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  expect(target.value).toMatchObject({
    kind: "archive",
    format: "dotnet-resources",
  });
});

it("inventories each resource with its value facts", async () => {
  const { path } = await writeResourceSet();
  const inspection = parseArtifactInspectionEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  expect(inspection.subject.root_format).toBe("dotnet-resources");
  const inventory = parseArtifactInventorySubstep(inspection);
  expect(inventory.coverage.status).toBe("complete");
  const row = (path: string) =>
    inventory.occurrences.find(({ logical_path }) => logical_path === path);
  expect(row("views/mainwindow.baml")).toMatchObject({
    hash_status: "verified",
    declared_size: BAML.length,
    format_metadata: {
      kind: "dotnet-resources-entry",
      value_kind: "stream",
      type_code_name: "Stream",
    },
  });
  expect(row("count")?.format_metadata).toMatchObject({
    value_kind: "scalar",
    value: 3,
  });
  expect(row("layout")?.format_metadata).toMatchObject({
    value_kind: "serialized",
    user_type_name: "Contoso.Layout, Contoso",
  });
  expect(inspection.next_probes.map(({ operation }) => operation)).toEqual([
    "extract_artifact",
    "inspect_baml",
  ]);
  expect(row(".")?.format_metadata).toMatchObject({
    kind: "dotnet-resources",
    resource_count: 4,
    type_names: ["Contoso.Layout, Contoso"],
  });
});

it("retains Local DateTime boundary instants in public inspection Evidence", async () => {
  const directory = await createTestTempDirectory("rea-dotnet-dates-");
  const path = join(directory, "Dates.resources");
  await writeFile(
    path,
    dotnetResourcesFile({
      LocalMax: resourceDateTime(3_155_379_155_999_999_999n, 2),
      LocalBeforeEpoch: resourceDateTime((1n << 62n) - 1n, 2),
      UtcMax: resourceDateTime(3_155_378_975_999_999_999n, 1),
    }),
  );
  const inspection = parseArtifactInspectionEvidence(
    projectCliAnalysisResult(
      await runProviderAnalysis(path, "inspect_artifact", {}),
    ),
  );
  const inventory = parseArtifactInventorySubstep(inspection);
  const metadata = (name: string) =>
    inventory.occurrences.find((row) => row.logical_path === name)
      ?.format_metadata;
  expect(inventory.coverage.status).toBe("complete");
  expect(metadata("LocalMax")).toMatchObject({
    type_code_name: "DateTime",
    value: "+010000-01-01T04:59:59.9999999Z",
    date_time_kind: "local",
  });
  expect(metadata("LocalBeforeEpoch")).toMatchObject({
    value: "0000-12-31T23:59:59.9999999Z",
    date_time_kind: "local",
  });
  expect(metadata("UtcMax")).toMatchObject({
    value: "9999-12-31T23:59:59.9999999Z",
    date_time_kind: "utc",
  });
});

it("extracts resource payloads to files", async () => {
  const { directory, path } = await writeResourceSet();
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
  expect(
    (await readFile(join(output, "views/mainwindow.baml"))).equals(BAML),
  ).toBe(true);
  expect(await readFile(join(output, "strings/title"), "utf8")).toBe("Listary");
});

it("refuses a set over the resource count and names the limit to raise", async () => {
  const { path } = await writeResourceSet();
  const refused = projectCliAnalysisResult(
    await runProviderAnalysis(path, "inspect_artifact", {
      artifact_limits: { dotnet_resources: { resource_count: 3 } },
    }),
  );
  expect(refused).toMatchObject({
    code: "resource_constraint",
    details: {
      reader_limit: {
        parameter: "artifact_limits.dotnet_resources.resource_count",
        effective_value: 3,
        required_value: 4,
      },
    },
  });
  const raised = parseArtifactInspectionEvidence(
    projectCliAnalysisResult(
      await runProviderAnalysis(path, "inspect_artifact", {
        artifact_limits: { dotnet_resources: { resource_count: 4 } },
      }),
    ),
  );
  expect(raised.subject.root_format).toBe("dotnet-resources");
});

it("inventories flat names that collide as paths and extracts one at a time", async () => {
  const directory = await createTestTempDirectory("rea-dotnet-resources-");
  const path = join(directory, "Flat.resources");
  await writeFile(
    path,
    dotnetResourcesFile({
      a: resourceString("parent"),
      "a/b": resourceString("child"),
    }),
  );
  const inspection = parseArtifactInspectionEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const inventory = parseArtifactInventorySubstep(inspection);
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
