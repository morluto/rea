import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { inspectPacketLoggerEvidence } from "../../../src/application/packetLogger/PacketLoggerService.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import { analysisErrorRefusal } from "../../../src/domain/analysisErrorRefusal.js";
import { packetLoggerSchema } from "../../../src/domain/packetLogger/packetLogger.js";
import { PACKETLOGGER_BUDGETS } from "../../../src/domain/packetLogger/packetLoggerQuery.js";
import { createTestArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import { bleWearablePacketLoggerFixture } from "../../fixtures/packetLogger.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const saved = async (bytes: Buffer) => {
  const path = join(
    await createTestTempDirectory("rea-pklg-service-"),
    "bluetoothd-hci-latest.pklg",
  );
  await writeFile(path, bytes);
  return path;
};

it("reads a saved PacketLogger file with source digest and caller-selected parameters", async () => {
  const bytes = bleWearablePacketLoggerFixture("big-endian");
  const path = await saved(bytes);
  const okResult = await inspectPacketLoggerEvidence(
    { path, att_only: true, max_att_payload_bytes: 32 },
    createTestArtifactResourceScope(),
  );
  if (!okResult.ok) throw okResult.error;
  const capture = packetLoggerSchema.parse(okResult.value.normalized_result);
  expect(capture.artifact).toEqual({
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  });
  expect(capture.summary.att_packets).toBe(9);
  expect(capture.records).toHaveLength(9);
  expect(okResult.value.parameters).toEqual({
    path,
    att_only: true,
    max_att_payload_bytes: 32,
  });
});

it("names missing paths, adjustable budgets, fixed ceilings, and cancellations", async () => {
  const missingPath = join(
    await createTestTempDirectory("rea-pklg-missing-"),
    "absent.pklg",
  );
  const missing = await inspectPacketLoggerEvidence(
    { path: missingPath },
    createTestArtifactResourceScope(),
  );
  if (missing.ok || !(missing.error instanceof AnalysisInputError))
    throw new Error("Expected input refusal");
  expect(missing.error.issues[0]?.message).toContain(missingPath);

  const bytes = bleWearablePacketLoggerFixture("big-endian");
  const path = await saved(bytes);
  const tooLarge = await inspectPacketLoggerEvidence(
    { path, max_file_bytes: 16 },
    createTestArtifactResourceScope(),
  );
  if (
    tooLarge.ok ||
    !(tooLarge.error instanceof AnalysisResourceConstraintError)
  )
    throw new Error("Expected resource-constraint refusal");
  expect(analysisErrorRefusal(tooLarge.error)).toMatchObject({
    kind: "adjustable_budget",
    operation: "inspect_packetlogger",
    budget: {
      parameter: "max_file_bytes",
      effective_value: 16,
      required_value: bytes.length,
    },
  });

  const oversizedPath = await saved(Buffer.alloc(0));
  const file = await open(oversizedPath, "w");
  try {
    await file.truncate(PACKETLOGGER_BUDGETS.max_file_bytes.maximum + 1);
  } finally {
    await file.close();
  }
  const fixedCeiling = await inspectPacketLoggerEvidence(
    { path: oversizedPath },
    createTestArtifactResourceScope(),
  );
  if (fixedCeiling.ok) throw new Error("Expected fixed-ceiling refusal");
  expect(analysisErrorRefusal(fixedCeiling.error)).toMatchObject({
    kind: "fixed_ceiling",
    operation: "inspect_packetlogger",
  });

  const controller = new AbortController();
  controller.abort(new Error("aborted before packetlogger parse"));
  const cancelled = await inspectPacketLoggerEvidence(
    { path },
    createTestArtifactResourceScope(),
    { signal: controller.signal },
  );
  expect(cancelled.ok).toBe(false);
  if (!cancelled.ok)
    expect(cancelled.error._tag).toBe("AnalysisCancelledError");
});
