import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";

import { expect, it, vi } from "vitest";

import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import {
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  CARGO_MANIFEST_BUDGETS,
  CARGO_MANIFEST_FACT_BYTES,
  CARGO_MANIFEST_MAX_FILE_BYTES,
} from "../../../src/domain/cargoManifest/cargoManifest.js";
import { inspectCargoManifestEvidence } from "../../../src/application/cargoManifest/CargoManifestService.js";
import { inspectApiContractEvidence } from "../../../src/application/apiContract/ApiContractService.js";
import { inspectEvtxArchiveEvidence } from "../../../src/application/evtxArchive/EvtxArchiveService.js";
import { inspectNetTraceEvidence } from "../../../src/application/netTrace/NetTraceService.js";
import { inspectNtfsJournalEvidence } from "../../../src/application/ntfs/NtfsJournalService.js";
import { inspectPerfDataEvidence } from "../../../src/application/perfData/PerfDataService.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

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

it("cancels new snapshot requests while an earlier descriptor cleanup is pending", async () => {
  const previousPath = await manifestFile();
  const path = await manifestFile();
  const apiPath = join(
    await createTestTempDirectory("rea-contract-admission-"),
    "contract.json",
  );
  await writeFile(
    apiPath,
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Fixture", version: "1" },
      paths: {},
    }),
  );
  const resources = new ArtifactResourceScope();
  const controller = new AbortController();
  const retry = phaseGate();
  const cleanupFailure = Object.assign(
    new Error("earlier descriptor close failed"),
    { code: "EIO" },
  );
  const cancelReason = Object.assign(new Error("caller cancelled"), {
    code: "EIO",
  });
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockRejectedValueOnce(cleanupFailure)
    .mockImplementationOnce(() => retry.hold());
  const requests: Promise<unknown>[] = [];
  try {
    const previous = await inspectCargoManifestEvidence(
      { path: previousPath },
      resources,
    );
    if (previous.ok) throw new Error("Expected the retained descriptor");
    expect(previous.error.cleanupIncomplete).toBe(true);
    const owner = close.mock.contexts[0];
    if (!(owner instanceof OwnedFileHandle))
      throw new Error("Expected a retained file descriptor");

    const preCancelled = await inspectCargoManifestEvidence(
      { path },
      resources,
      {
        signal: AbortSignal.abort(cancelReason),
      },
    );
    if (preCancelled.ok)
      throw new Error("Expected cancellation before admission");
    expect(preCancelled.error).toBeInstanceOf(AnalysisCancelledError);
    expect(preCancelled.error.cause).toBe(cancelReason);
    expect(close).toHaveBeenCalledTimes(1);

    const signal = controller.signal;
    const cargo = inspectCargoManifestEvidence({ path }, resources, { signal });
    requests.push(cargo);
    await retry.reached(cargo, "earlier descriptor cleanup retry");
    const cancelled = [
      ["cargo manifest", cargo],
      [
        "API contract",
        inspectApiContractEvidence({ path: apiPath }, resources, { signal }),
      ],
      [
        "event log",
        inspectEvtxArchiveEvidence({ path }, resources, { signal }),
      ],
      [".NET trace", inspectNetTraceEvidence({ path }, resources, { signal })],
      [
        "perf recording",
        inspectPerfDataEvidence({ path }, resources, { signal }),
      ],
      [
        "NTFS journal",
        inspectNtfsJournalEvidence(
          { mft_path: path, journal_path: path },
          resources,
          signal,
        ),
      ],
    ] as const;
    const waiting = new Set(cancelled.map(([name]) => name));
    const outcomes = cancelled.map(async ([name, inspection]) => {
      const result = await inspection;
      waiting.delete(name);
      return result;
    });
    const live = inspectCargoManifestEvidence({ path }, resources);
    requests.push(...outcomes, live);
    controller.abort(cancelReason);

    await scheduler.yield();
    expect([...waiting]).toEqual([]);
    for (const result of await Promise.all(outcomes)) {
      if (result.ok) throw new Error("A cancelled request was admitted");
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(cancelReason);
      expect(result.error.cleanupIncomplete).toBe(false);
    }
    expect(close).toHaveBeenCalledTimes(2);
    expect(owner.handle.fd).toBeGreaterThanOrEqual(0);

    retry.reject(cleanupFailure);
    const liveResult = await live;
    if (liveResult.ok)
      throw new Error("Expected the live request to see cleanup failure");
    expect(liveResult.error.cleanupIncomplete).toBe(true);
    expect(liveResult.error.cleanupResources).toContain(previousPath);
    expect(owner.handle.fd).toBeGreaterThanOrEqual(0);

    close.mockRestore();
    await expect(
      inspectCargoManifestEvidence({ path }, resources),
    ).resolves.toMatchObject({
      ok: true,
    });
    expect(owner.handle.fd).toBe(-1);
    expect(previous.error.cleanupIncomplete).toBe(false);
    expect(liveResult.error.cleanupIncomplete).toBe(false);
  } finally {
    retry.release();
    await Promise.allSettled(requests);
    close.mockRestore();
    await resources.close();
  }
});
