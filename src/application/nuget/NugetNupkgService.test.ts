import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { NugetNupkgService } from "./NugetNupkgService.js";
import type { NugetNupkg } from "../../domain/nuget/nupkg.js";

const identity = {
  id: "fixture-nuget-nupkg",
  name: "Source-owned nupkg reader seam",
  version: "1",
};
const report: NugetNupkg = {
  artifact: {
    path: "/artifacts/pkg.nupkg",
    sha256: "a".repeat(64),
    bytes: 64,
  },
  identity: {
    id: "Demo.Package",
    version: "1.0.0",
    authors: "Alice",
    description: "Demo",
    development_dependency: null,
  },
  license: { type: "expression", value: "MIT" },
  repository: {
    type: "git",
    url: "https://example.invalid/demo",
    url_credentials_redacted: false,
    commit: null,
    branch: null,
  },
  dependency_groups: [],
  contents: [
    {
      name: "Demo.Package.nuspec",
      path: "Demo.Package.nuspec",
      uncompressed_size: 12,
      compressed_size: 12,
      role: "nuspec",
      encrypted: false,
    },
  ],
  nuspec: {
    path: "Demo.Package.nuspec",
    bytes: 12,
    source: "root-nuspec",
  },
  coverage: { status: "complete", entries: 1, examined_nuspec_bytes: 12 },
  limitations: [
    "This workflow reads the .nupkg ZIP and .nuspec metadata without restoring, executing, or contacting a NuGet feed.",
  ],
};

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "pkg.nupkg",
    (inspect) =>
      new NugetNupkgService({ close: async () => {}, identity, inspect }),
    "/artifacts/pkg\0.nupkg",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    (inspect) =>
      new NugetNupkgService({ close: async () => {}, identity, inspect }),
  );
  expect(evidence).toMatchObject({
    operation: "inspect_nuget_nupkg",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});
