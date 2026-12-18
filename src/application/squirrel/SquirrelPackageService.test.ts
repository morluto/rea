import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { ArtifactOperationError } from "../../domain/artifactOperationError.js";
import { err } from "../../domain/result.js";
import { SquirrelPackageService } from "./SquirrelPackageService.js";
import type { SquirrelPackage } from "../../domain/squirrel/squirrelPackage.js";

const identity = {
  id: "fixture-squirrel-package",
  name: "Source-owned Squirrel reader seam",
  version: "1",
};
const report: SquirrelPackage = {
  artifact: {
    path: "/artifacts/RELEASES",
    sha256: "a".repeat(64),
    bytes: 64,
  },
  kind: "releases",
  flavor: "unknown",
  setup: null,
  releases: {
    source: "/artifacts/RELEASES",
    entries: [
      {
        line: 1,
        sha1: "b".repeat(40),
        filename: "App-1.0.0-full.nupkg",
        size: 10,
        kind: "full",
        staging_percentage: null,
        check: {
          status: "missing",
          compared: "App-1.0.0-full.nupkg",
          observed_sha1: null,
          observed_bytes: null,
          reason: null,
        },
      },
    ],
    malformed_lines: [],
  },
  packages: [],
  coverage: { status: "partial", entries: 1 },
  limitations: [
    "This workflow reads Squirrel.Windows installers, packages and RELEASES files without running Setup.exe or Update.exe, applying delta packages, or contacting an update feed.",
  ],
};

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "RELEASES",
    (inspect) =>
      new SquirrelPackageService({ close: async () => {}, identity, inspect }),
    "/artifacts/REL\0EASES",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    (inspect) =>
      new SquirrelPackageService({ close: async () => {}, identity, inspect }),
  );
  expect(evidence).toMatchObject({
    operation: "inspect_squirrel_package",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it("returns Evidence for a completed report whose final close failed", async () => {
  const failure = new ArtifactOperationError(
    "inspect_squirrel_package",
    "io",
    undefined,
    "Fixture descriptor close unavailable",
  );
  failure.retainPartialObservation(report);
  const result = await new SquirrelPackageService({
    close: async () => {},
    identity,
    inspect: async () => err(failure),
  }).inspect({ path: report.artifact.path });
  if (result.ok) throw new Error("Expected the close failure to stay primary");
  expect(result.error.partialObservation).toMatchObject({
    operation: "inspect_squirrel_package",
    normalized_result: report,
  });
});
