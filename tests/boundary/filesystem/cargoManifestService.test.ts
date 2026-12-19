import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  CARGO_MANIFEST_BUDGETS,
  CARGO_MANIFEST_FACT_BYTES,
  CARGO_MANIFEST_MAX_FILE_BYTES,
} from "../../../src/domain/cargoManifest/cargoManifest.js";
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

it("reports structured max_file_bytes details.limit and retries when raised", async () => {
  const path = await manifestFile();
  const requiredBytes = Buffer.byteLength(MANIFEST);
  const resources = new ArtifactResourceScope();
  try {
    const error = refusal(
      await inspectCargoManifestEvidence(
        { path, max_file_bytes: 16 },
        resources,
      ),
    );
    expect(error.resource).toBe("file-size");
    expect(error.reportedLimits).toMatchObject({ max_file_bytes: 16 });
    expect(error.fixedAllowance).toBeUndefined();
    const projected = projectAnalysisError(error);
    expect(projected.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: 16,
      unit: "bytes",
      minimum: 1,
      maximum: CARGO_MANIFEST_BUDGETS.max_file_bytes.maximum,
      default_value: CARGO_MANIFEST_MAX_FILE_BYTES,
      applies_at: "next_call",
      required_value: requiredBytes,
    });
    expect(projected.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      control: "max_file_bytes",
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

it("reports adjustable max_file_bytes when the default 32 MiB budget refuses a file", async () => {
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
    expect(error.fixedAllowance).toBeUndefined();
    const projected = projectAnalysisError(error);
    expect(projected.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: CARGO_MANIFEST_MAX_FILE_BYTES,
      unit: "bytes",
      minimum: 1,
      maximum: CARGO_MANIFEST_BUDGETS.max_file_bytes.maximum,
      default_value: CARGO_MANIFEST_MAX_FILE_BYTES,
      applies_at: "next_call",
      required_value: CARGO_MANIFEST_MAX_FILE_BYTES + 1,
    });
    expect(projected.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      control: "max_file_bytes",
      required_value: CARGO_MANIFEST_MAX_FILE_BYTES + 1,
    });
  } finally {
    await resources.close();
  }
});

it("reads a valid manifest larger than 32 MiB when max_file_bytes is raised", async () => {
  const paddingBytes =
    CARGO_MANIFEST_MAX_FILE_BYTES + 1024 - Buffer.byteLength(MANIFEST) - 3;
  const text = `${MANIFEST}# ${"x".repeat(paddingBytes)}\n`;
  const requiredBytes = Buffer.byteLength(text);
  expect(requiredBytes).toBeGreaterThan(CARGO_MANIFEST_MAX_FILE_BYTES);
  const path = await manifestFile(text);
  const resources = new ArtifactResourceScope();
  try {
    const error = refusal(
      await inspectCargoManifestEvidence({ path }, resources),
    );
    expect(error.resource).toBe("file-size");
    expect(error.fixedAllowance).toBeUndefined();
    const projected = projectAnalysisError(error);
    expect(projected.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: CARGO_MANIFEST_MAX_FILE_BYTES,
      unit: "bytes",
      minimum: 1,
      maximum: CARGO_MANIFEST_BUDGETS.max_file_bytes.maximum,
      default_value: CARGO_MANIFEST_MAX_FILE_BYTES,
      applies_at: "next_call",
      required_value: requiredBytes,
    });
    const retry = await inspectCargoManifestEvidence(
      { path, max_file_bytes: 36 * 1024 * 1024 },
      resources,
    );
    if (!retry.ok) throw retry.error;
    expect(retry.value.observation.bytes).toBe(requiredBytes);
    expect(retry.value.evidence.parameters).toEqual({
      path,
      max_file_bytes: 36 * 1024 * 1024,
    });
  } finally {
    await resources.close();
  }
});

it("reports max_file_bytes at its maximum when a file exceeds 256 MiB", async () => {
  const file = await manifestFile();
  const path = `${file}.max`;
  const maximum = CARGO_MANIFEST_BUDGETS.max_file_bytes.maximum;
  const handle = await open(path, "w");
  await handle.truncate(maximum + 1);
  await handle.close();
  const resources = new ArtifactResourceScope();
  try {
    const error = refusal(
      await inspectCargoManifestEvidence(
        { path, max_file_bytes: maximum },
        resources,
      ),
    );
    expect(error.resource).toBe("file-size");
    expect(error.fixedAllowance).toBeUndefined();
    const projected = projectAnalysisError(error);
    expect(projected.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: maximum,
      unit: "bytes",
      minimum: 1,
      maximum,
      default_value: CARGO_MANIFEST_MAX_FILE_BYTES,
      applies_at: "next_call",
      required_value: maximum + 1,
    });
    expect(projected.remediation.action).toContain("already at its maximum");
  } finally {
    await resources.close();
  }
});

it("reports structured max_fact_bytes details.limit with partial observation and retries when raised", async () => {
  const path = await manifestFile();
  const resources = new ArtifactResourceScope();
  try {
    const error = refusal(
      await inspectCargoManifestEvidence(
        { path, max_fact_bytes: 1 },
        resources,
      ),
    );
    expect(error.resource).toBe("memory");
    expect(error.fixedAllowance).toBeUndefined();
    const projected = projectAnalysisError(error);
    expect(projected.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_fact_bytes",
      effective_value: 1,
      unit: "bytes",
      minimum: 1,
      maximum: CARGO_MANIFEST_BUDGETS.max_fact_bytes.maximum,
      default_value: CARGO_MANIFEST_FACT_BYTES,
      applies_at: "next_call",
    });
    expect(projected.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      control: "max_fact_bytes",
    });
    expect(projected.details?.partial_observation).toMatchObject({
      kind: "file-snapshot-hash",
      path,
      bytes: Buffer.byteLength(MANIFEST),
    });
    const retry = await inspectCargoManifestEvidence(
      { path, max_fact_bytes: 4096 },
      resources,
    );
    if (!retry.ok) throw retry.error;
  } finally {
    await resources.close();
  }
});

it("records only the parameters the caller selected in Evidence", async () => {
  const path = await manifestFile();
  const resources = new ArtifactResourceScope();
  try {
    const selected = await inspectCargoManifestEvidence({ path }, resources);
    const explicitFile = await inspectCargoManifestEvidence(
      { path, max_file_bytes: CARGO_MANIFEST_MAX_FILE_BYTES },
      resources,
    );
    const explicitFact = await inspectCargoManifestEvidence(
      { path, max_fact_bytes: CARGO_MANIFEST_FACT_BYTES },
      resources,
    );
    if (!selected.ok) throw selected.error;
    if (!explicitFile.ok) throw explicitFile.error;
    if (!explicitFact.ok) throw explicitFact.error;
    expect(selected.value.evidence.parameters).toEqual({ path });
    expect(explicitFile.value.evidence.parameters).toEqual({
      path,
      max_file_bytes: CARGO_MANIFEST_MAX_FILE_BYTES,
    });
    expect(explicitFact.value.evidence.parameters).toEqual({
      path,
      max_fact_bytes: CARGO_MANIFEST_FACT_BYTES,
    });
  } finally {
    await resources.close();
  }
});
