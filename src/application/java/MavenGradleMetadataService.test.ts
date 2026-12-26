import { fixtureArtifact } from "../../../tests/fixtures/artifactEvidence.js";
import { expect, it } from "vitest";

import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import { ok } from "../../domain/result.js";
import { parseMavenGradleMetadata } from "../../java/MavenGradleMetadataParser.js";
import {
  gradleModuleFixture,
  mavenPomFixture,
} from "../../java/MavenGradleMetadata.fixture.js";
import { MavenGradleMetadataService } from "./MavenGradleMetadataService.js";

const reportFor = (path: string, text: string) => {
  const bytes = Buffer.from(text);
  return parseMavenGradleMetadata(bytes, fixtureArtifact(path, bytes));
};

const mavenReport = reportFor("/artifacts/pom.xml", mavenPomFixture);
const gradleReport = reportFor("/artifacts/demo.module", gradleModuleFixture);

const serviceFor = (report: typeof mavenReport) =>
  new MavenGradleMetadataService({
    identity: { id: "metadata", name: "Metadata fixture", version: "1" },
    close: async () => {},
    inspect: async () => ok(report),
  });

it.each([mavenReport, gradleReport])(
  "accepts $format at the selected byte limit and refuses one byte less",
  async (report) => {
    const { path, bytes } = report.artifact;
    const service = serviceFor(report);
    const input = { path, max_file_bytes: bytes };
    const accepted = await service.inspect({ ...input });
    if (!accepted.ok) throw accepted.error;
    expect(accepted.value.parameters).toEqual(input);
    const excess = await service.inspect({ path, max_file_bytes: bytes - 1 });
    if (excess.ok) throw new Error("Accepted oversized report");
    expect(excess.error).toBeInstanceOf(AnalysisOutputError);
  },
);

const asVariantDependency = (row: object) => ({
  ...row,
  origin: "variant-dependencies",
});

it.for([
  {
    name: "a Maven row attributed to a Gradle variant",
    report: {
      ...mavenReport,
      dependencies: mavenReport.dependencies.map(asVariantDependency),
    },
  },
  {
    name: "a Gradle report without its format payload",
    report: { ...gradleReport, gradle: null },
  },
  {
    name: "a dependency origin from the wrong Gradle collection",
    report: {
      ...gradleReport,
      dependency_management:
        gradleReport.dependency_management.map(asVariantDependency),
    },
  },
  {
    name: "complete coverage with the wrong examined byte count",
    report: {
      ...mavenReport,
      coverage: {
        status: "complete",
        examined_bytes: mavenReport.artifact.bytes + 8,
      },
    },
  },
  {
    name: "an artifact identity different from the caller path",
    path: "/other/pom.xml",
    report: mavenReport,
  },
])("rejects $name before forming Evidence", async ({ report, path }) => {
  const result = await serviceFor(report as typeof mavenReport).inspect({
    path: path ?? report.artifact.path,
  });
  if (result.ok) throw new Error("Provider output entered Evidence");
  expect(result.error).toBeInstanceOf(AnalysisOutputError);
});
