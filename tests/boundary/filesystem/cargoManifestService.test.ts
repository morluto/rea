import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { CARGO_MANIFEST_MAX_FILE_BYTES } from "../../../src/domain/cargoManifest/cargoManifest.js";
import { inspectCargoManifestEvidence } from "../../../src/application/cargoManifest/CargoManifestService.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const MANIFEST = `[package]
name = "demo"
version = "0.1.0"
`;

const manifestFile = async (text = MANIFEST) => {
  const root = await createTestTempDirectory("rea-cargo-manifest-");
  const path = join(root, "Cargo.toml");
  await writeFile(path, text);
  return path;
};

const refusal = <T>(
  result: { ok: true; value: T } | { ok: false; error: AnalysisError },
) => {
  if (result.ok) throw new Error("Expected a refusal");
  const { error } = result;
  if (!(error instanceof AnalysisResourceConstraintError)) throw error;
  return error;
};

it("reports the caller's own file-size budget rather than the release maximum", async () => {
  const text = `${MANIFEST}# ${"x".repeat(4096)}\n`;
  const path = await manifestFile(text);
  const resources = new ArtifactResourceScope();
  try {
    const error = refusal(
      await inspectCargoManifestEvidence(
        { path, max_file_bytes: 1024 },
        resources,
      ),
    );
    expect(error.resource).toBe("file-size");
    expect(error.reportedLimits).toMatchObject({ max_file_bytes: 1024 });
    expect(error.fixedAllowance).toBeUndefined();
    const requiredBytes = Buffer.byteLength(text);
    const projected = projectAnalysisError(error);
    expect(projected.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      required_value: requiredBytes,
    });
    expect(projected.remediation.action).toContain(
      `at least ${String(requiredBytes)} bytes`,
    );
    const retry = await inspectCargoManifestEvidence(
      { path, max_file_bytes: requiredBytes },
      resources,
    );
    if (!retry.ok) throw retry.error;
  } finally {
    await resources.close();
  }
});

it("reports the release maximum as a fixed ceiling when that is what refused the file", async () => {
  // A caller that omits max_file_bytes selects the release maximum, so an
  // oversized manifest is refused at that ceiling and must not be reported as
  // a budget the caller can raise.
  const file = await manifestFile();
  const path = `${file}.large`;
  const handle = await open(path, "w");
  await handle.truncate(CARGO_MANIFEST_MAX_FILE_BYTES + 1);
  await handle.close();
  const resources = new ArtifactResourceScope();
  try {
    const error = refusal(
      await inspectCargoManifestEvidence({ path }, resources),
    );
    expect(error.resource).toBe("file-size");
    expect(error.fixedAllowance).toMatchObject({
      name: "The Cargo manifest input allowance",
      limit: CARGO_MANIFEST_MAX_FILE_BYTES,
      unit: "bytes",
    });
  } finally {
    await resources.close();
  }
});

it("records only the parameters the caller selected in Evidence", async () => {
  const path = await manifestFile();
  const resources = new ArtifactResourceScope();
  try {
    const selected = await inspectCargoManifestEvidence({ path }, resources);
    const explicit = await inspectCargoManifestEvidence(
      { path, max_file_bytes: CARGO_MANIFEST_MAX_FILE_BYTES },
      resources,
    );
    if (!selected.ok) throw selected.error;
    if (!explicit.ok) throw explicit.error;
    expect(selected.value.evidence.parameters).toEqual({ path });
    expect(explicit.value.evidence.parameters).toEqual({
      path,
      max_file_bytes: CARGO_MANIFEST_MAX_FILE_BYTES,
    });
  } finally {
    await resources.close();
  }
});
