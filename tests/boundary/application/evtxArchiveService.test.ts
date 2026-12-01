import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";

import { expect, it, onTestFinished } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import { analysisErrorRefusal } from "../../../src/domain/analysisErrorRefusal.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { EVTX_ARCHIVE_BUDGETS } from "../../../src/domain/evtxArchive/evtxArchiveQuery.js";
import { evtxArchiveSchema } from "../../../src/domain/evtxArchive/evtxArchive.js";
import { inspectEvtxArchiveEvidence } from "../../../src/application/evtxArchive/EvtxArchiveService.js";

it("reports the selected path and cause when it cannot resolve the event log", async () => {
  const root = await createTestTempDirectory("rea-evtx-missing-");
  const blocker = join(root, "file");
  await writeFile(blocker, "x");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  for (const [path, code] of [
    [join(root, "missing.evtx"), "ENOENT"],
    [join(blocker, "child.evtx"), "ENOTDIR"],
  ] as const) {
    const result = await inspectEvtxArchiveEvidence({ path }, resources);
    expect(result.ok).toBe(false);
    if (result.ok || !(result.error instanceof AnalysisInputError))
      throw new Error("Expected input refusal");
    // The path is well formed; the host refused it as a regular file, so the
    // refusal names its own next step instead of the input schema.
    expect(result.error.conformsToInputContract).toBe(true);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      remediation: {
        action:
          "Select an existing, readable regular file as path, then retry.",
      },
    });
    expect(projectAnalysisError(result.error)).not.toHaveProperty("recovery");
    expect(result.error.issues).toEqual([
      {
        path: ["path"],
        reason: "invalid_value",
        message: expect.stringContaining(path),
      },
    ]);
    expect(result.error.issues[0]?.message).toContain(code);
  }
});

it("names max_file_bytes as adjustable when the log exceeds the caller budget", async () => {
  const root = await createTestTempDirectory("rea-evtx-budget-");
  const path = join(root, "events.evtx");
  await writeFile(path, "ElfFile\0");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const result = await inspectEvtxArchiveEvidence(
    { path, max_file_bytes: 4 },
    resources,
  );
  expect(result.ok).toBe(false);
  if (result.ok || !(result.error instanceof AnalysisResourceConstraintError))
    throw new Error("Expected a resource-constraint refusal");
  // Recovery is derived by the shared adjustable-budget formatter from the
  // typed limit, so it names the per-call control rather than a bolt-on
  // sentence, and the CLI adapter can spell it as --max-file-bytes.
  expect(projectAnalysisError(result.error).remediation.action).toContain(
    "max_file_bytes",
  );
});

it("binds the refused max_file_bytes as an adjustable budget that names the needed size", async () => {
  const root = await createTestTempDirectory("rea-evtx-budget-limit-");
  const path = join(root, "events.evtx");
  await writeFile(path, "ElfFile\0");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const result = await inspectEvtxArchiveEvidence(
    { path, max_file_bytes: 4 },
    resources,
  );
  if (result.ok || !(result.error instanceof AnalysisResourceConstraintError))
    throw new Error("Expected a resource-constraint refusal");
  // The public refusal must be an adjustable budget, not a bolt-on sentence:
  // without a bound parameter limit the caller learns neither the control nor
  // the value that would admit the log.
  expect(analysisErrorRefusal(result.error)).toEqual({
    kind: "adjustable_budget",
    operation: "inspect_evtx_archive",
    budget: {
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: 4,
      unit: "bytes",
      minimum: 1,
      maximum: EVTX_ARCHIVE_BUDGETS.max_file_bytes.maximum,
      default_value: EVTX_ARCHIVE_BUDGETS.max_file_bytes.default_value,
      applies_at: "next_call",
      required_value: 8,
    },
  });
});

it("keeps budget fields the caller omitted out of Evidence parameters", async () => {
  const root = await createTestTempDirectory("rea-evtx-evidence-parameters-");
  const path = join(root, "events.evtx");
  await writeFile(path, "ElfFile\0");
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const result = await inspectEvtxArchiveEvidence({ path }, resources);
  if (!result.ok) throw new Error(result.error.message);
  // A caller that selected only the path must not read back REA's resolved
  // budgets as their own selection.
  expect(result.value.evidence.parameters).toEqual({ path });
});

it("reports a fixed ceiling when a complete log cannot fit any valid file budget", async () => {
  const root = await createTestTempDirectory("rea-evtx-ceiling-");
  const path = join(root, "large.evtx");
  const file = await open(path, "w");
  try {
    await file.truncate(EVTX_ARCHIVE_BUDGETS.max_file_bytes.maximum + 1);
  } finally {
    await file.close();
  }
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const result = await inspectEvtxArchiveEvidence({ path }, resources);
  if (result.ok) throw new Error("Expected size refusal");
  expect(analysisErrorRefusal(result.error)).toMatchObject({
    kind: "fixed_ceiling",
    ceiling: {
      kind: "input",
      limit: EVTX_ARCHIVE_BUDGETS.max_file_bytes.maximum,
    },
  });
});

/**
 * A `wevtutil epl` export: the header declares one chunk and a 4 KiB header
 * block, and the file keeps unused 64 KiB slots after the declared chunks.
 */
const exportedLog = (spareSlots: readonly Buffer[]): Buffer => {
  const header = Buffer.alloc(4096);
  header.write("ElfFile\0", 0, "latin1");
  header.writeUInt16LE(2, 0x24);
  header.writeUInt16LE(3, 0x26);
  header.writeUInt16LE(4096, 0x28);
  header.writeUInt16LE(1, 0x2a);
  const chunk = Buffer.alloc(65_536);
  chunk.write("ElfChnk\0", 0, "latin1");
  chunk.writeBigUInt64LE(1n, 0x18);
  chunk.writeBigUInt64LE(1n, 0x20);
  chunk.writeUInt32LE(512, 0x2c);
  chunk.writeUInt32LE(540, 0x30);
  chunk.writeUInt32LE(0x2a2a, 512);
  chunk.writeUInt32LE(28, 516);
  chunk.writeBigUInt64LE(1n, 520);
  chunk.writeUInt32LE(28, 536);
  chunk.writeUInt32LE(
    crc32(Buffer.concat([chunk.subarray(0, 0x78), chunk.subarray(0x80, 512)])),
    0x7c,
  );
  return Buffer.concat([header, chunk, ...spareSlots]);
};

const inventory = async (bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-evtx-spare-slots-");
  const path = join(root, "exported.evtx");
  await writeFile(path, bytes);
  const resources = new ArtifactResourceScope();
  onTestFinished(() => resources.close());
  const result = await inspectEvtxArchiveEvidence({ path }, resources);
  if (!result.ok) throw result.error;
  return evtxArchiveSchema.parse(result.value.evidence.normalized_result);
};

it("treats all-zero slots after the declared chunk count as unused space", async () => {
  const archive = await inventory(
    exportedLog([Buffer.alloc(65_536), Buffer.alloc(65_536)]),
  );
  expect(archive.file_version).toMatchObject({
    chunk_count: 1,
    physical_chunk_count: 3,
  });
  expect(archive.summary).toEqual({ chunks: 1, events: 1, diagnostics: 0 });
  expect(archive.source_coverage.status).toBe("complete-within-scope");
});

it("keeps a nonzero slot after the declared chunk count visible", async () => {
  // Bytes past the declared chunks may hold recoverable records, so only an
  // all-zero slot is unused space.
  const dirty = Buffer.alloc(65_536);
  dirty[65_535] = 1;
  const archive = await inventory(exportedLog([Buffer.alloc(65_536), dirty]));
  expect(
    archive.diagnostics.map(({ code, chunk_number }) => [code, chunk_number]),
  ).toEqual([
    ["chunk-count-mismatch", null],
    ["invalid-chunk", 2],
  ]);
  expect(archive.source_coverage.status).toBe("partial");
});
