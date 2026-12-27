import { successfulTool as call } from "../../support/mcp/mcpFixture.js";
import type { Client } from "@modelcontextprotocol/client";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { phaseGate, settledCause } from "../../support/lifecycleHarness.js";
import { z } from "zod";

import { FUNCTION_COMPARISON_EXAMPLE } from "../../../src/contracts/functionComparisonExample.js";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { OwnedStagedOutput } from "../../../src/filesystem/OwnedStagedOutput.js";
import { silentLogger } from "../../../src/logger.js";
import { ProcessCaptureError } from "../../../src/process/capture/ProcessCaptureError.js";
import { ProcessCaptureResourceScope } from "../../../src/process/capture/ProcessCaptureLifecycle.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpEvidenceBundle } from "../../fixtures/mcpEvidenceBundle.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const closeStagedOutput = OwnedStagedOutput.prototype.close;

const currentBundle = async (client: Client) =>
  parseMcpEvidenceBundle(await call(client, "get_evidence_bundle"));

const fixture = async () => {
  const root = await createTestTempDirectory("rea-reset-artifact-cleanup-");
  const source = FUNCTION_COMPARISON_EXAMPLE.left;
  const inputPath = join(root, "fixture.json");
  await writeFile(inputPath, JSON.stringify(createEvidenceBundle([source])));
  const createClient = vi.fn(() => {
    throw new Error("This target-free fixture must not acquire a provider");
  });
  const { client, session } = await createApplicationMcpHarness({
    session: createTestBinarySession(createClient),
    serverOptions: { environment: {}, logger: silentLogger },
  });
  await call(client, "import_evidence_bundle", { path: inputPath });
  const unknownFields = {
    severity: "medium",
    required_authority: "shipped-artifact",
    required_confidence: "observed",
    required_environment: null,
    recommended_probes: [],
    relationships: [],
    supporting_evidence_ids: [source.evidence_id],
    contradicting_evidence_ids: [],
  };
  const { unknown_id } = z
    .object({ result: z.object({ unknown_id: z.string() }) })
    .parse(
      (
        await call(client, "record_unknown", {
          ...unknownFields,
          question: "Which fixture revision supplied this Evidence?",
          domain: "provenance",
        })
      ).structuredContent,
    ).result;
  await call(client, "update_unknown", {
    ...unknownFields,
    unknown_id,
    expected_revision: 1,
    status: "investigating",
    resolution: null,
  });
  const before = await currentBundle(client);
  expect(before.unknowns.map(({ revision }) => revision)).toEqual([1, 2]);
  return { root, client, session, before, createClient };
};

it("retries retained export staging during close without clearing the investigation", async () => {
  const { root, client, before, createClient } = await fixture();
  const exportPath = join(root, "published.json");
  let stagingDirectory: string | undefined;
  let canRelease = false;
  const cleanup = vi
    .spyOn(OwnedStagedOutput.prototype, "close")
    .mockImplementation(async function (this: OwnedStagedOutput) {
      if (dirname(this.directory) === root) {
        stagingDirectory ??= this.directory;
        if (!canRelease)
          throw new Error("Controlled export staging cleanup refusal");
      }
      await closeStagedOutput.call(this);
    });
  try {
    const exported = await client.callTool({
      name: "export_evidence_bundle",
      arguments: { path: exportPath },
    });
    expect(parseMcpToolError(exported).error.code).toBe("cleanup_incomplete");
    if (stagingDirectory === undefined)
      throw new Error("Missing owned staging");
    const closed = await client.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(closed.isError).toBe(true);
    expect(parseMcpToolError(closed).error).toMatchObject({
      code: "cleanup_incomplete",
      recovery: { kind: "retry_cleanup", operation: "close_binary" },
      details: { resources: [stagingDirectory] },
    });
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(await currentBundle(client)).toEqual(before);
    await expect(access(stagingDirectory)).resolves.toBeUndefined();

    canRelease = true;
    await call(client, "close_binary");
    await expect(access(stagingDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      parseEvidenceBundle(JSON.parse(await readFile(exportPath, "utf8"))),
    ).toEqual(before);
    expect(await currentBundle(client)).toEqual(before);
    expect(createClient).not.toHaveBeenCalled();
  } finally {
    cleanup.mockRestore();
  }
});

it("keeps reset cancellation primary when retained export cleanup fails", async () => {
  const { root, client, session, before, createClient } = await fixture();
  const exportedPath = join(root, "published.json");
  const checkpointPath = join(root, "caller-checkpoint.json");
  const checkpoint = "caller-owned checkpoint";
  await writeFile(checkpointPath, checkpoint);
  const retry = phaseGate();
  const controller = new AbortController();
  const reason = new Error("cancel while retrying export staging cleanup");
  let retained: OwnedStagedOutput | undefined;
  let allowed = false;
  let attempts = 0;
  const close = vi
    .spyOn(OwnedStagedOutput.prototype, "close")
    .mockImplementation(async function (this: OwnedStagedOutput) {
      if (dirname(this.directory) === root) retained ??= this;
      if (this === retained) {
        if (++attempts === 2) await retry.hold();
        if (!allowed)
          throw new Error("Controlled export staging cleanup refusal");
      }
      await closeStagedOutput.call(this);
    });
  const reset = vi.spyOn(session, "resetInvestigation");
  let pending: Promise<unknown> | undefined;
  try {
    const exported = await client.callTool({
      name: "export_evidence_bundle",
      arguments: { path: exportedPath },
    });
    expect(parseMcpToolError(exported).error.code).toBe("cleanup_incomplete");
    if (retained === undefined) throw new Error("Expected retained staging");

    const request = {
      name: "reset_investigation",
      arguments: { save_path: checkpointPath, overwrite: true },
    };
    pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await retry.reached(pending, "retained export staging retry");
    const signal = reset.mock.calls[0]?.[0]?.signal;
    if (signal === undefined) throw new Error("Expected an MCP server signal");
    const notified = new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    controller.abort(reason);
    await notified;
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    retry.release();
    const completed = reset.mock.results[0];
    if (completed?.type !== "return")
      throw new Error("Expected the reset result");
    const result = await completed.value;
    if (result.ok)
      throw new Error("Expected retained cleanup after cancellation");
    expect(result.error.cleanupResources).toEqual([retained.directory]);
    expect(result.error.cleanupPrimary).toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: "reset_investigation",
    });
    expect(result.error.cleanupPrimary?.cause).toBe(signal.reason);
    expect(attempts).toBe(2);
    await access(retained.directory);
    expect(await readFile(checkpointPath, "utf8")).toBe(checkpoint);
    expect(await currentBundle(client)).toEqual(before);

    allowed = true;
    await call(client, request.name, request.arguments);
    expect(attempts).toBe(3);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(projectAnalysisError(result.error).code).toBe("cancelled");
    await expect(access(retained.directory)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      parseEvidenceBundle(JSON.parse(await readFile(checkpointPath, "utf8"))),
    ).toEqual(before);
    expect(await currentBundle(client)).toEqual(createEvidenceBundle([]));
    expect(createClient).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    allowed = true;
    retry.release();
    const completed = reset.mock.results[0];
    await Promise.allSettled([
      pending,
      completed?.type === "return" ? completed.value : undefined,
    ]);
    reset.mockRestore();
    close.mockRestore();
  }
});

it("drains ordinary exports and refuses reset until their retained artifact owner releases", async () => {
  const { root, client, session, before, createClient } = await fixture();
  const exportPath = join(root, "published.json");
  const checkpointPath = join(root, "caller-checkpoint.json");
  const checkpointBytes = Buffer.from("caller-owned checkpoint");
  await writeFile(checkpointPath, checkpointBytes);
  const ordinaryExportFinalCleanup = phaseGate();
  const originalProcessRetry =
    ProcessCaptureResourceScope.prototype.retryCleanup;
  let retainedOutput: OwnedStagedOutput | undefined;
  let cleanupAllowed = false;
  let processCleanupAllowed = true;
  let cleanupAttempts = 0;
  const processRoot = join(root, "simulated-retained-process-root");
  const processFailure = new ProcessCaptureError(
    "Controlled retained process cleanup refusal",
    {
      reason: "cleanup_incomplete",
      cleanup: {
        reason: "Controlled retained process cleanup refusal",
        resources: [processRoot],
      },
    },
  );
  const retryProcess = vi
    .spyOn(ProcessCaptureResourceScope.prototype, "retryCleanup")
    .mockImplementation(async function (this: ProcessCaptureResourceScope) {
      if (!processCleanupAllowed) throw processFailure;
      await originalProcessRetry.call(this);
    });
  const close = vi
    .spyOn(OwnedStagedOutput.prototype, "close")
    .mockImplementation(async function (this: OwnedStagedOutput) {
      if (dirname(this.directory) === root && retainedOutput === undefined) {
        await access(exportPath);
        retainedOutput = this;
      }
      if (this === retainedOutput) {
        cleanupAttempts += 1;
        await ordinaryExportFinalCleanup.hold();
        if (!cleanupAllowed)
          throw new Error("Controlled ordinary-export staging cleanup refusal");
      }
      await closeStagedOutput.call(this);
    });
  const pending: Promise<unknown>[] = [];
  try {
    const exporting = client.callTool({
      name: "export_evidence_bundle",
      arguments: { path: exportPath },
    });
    pending.push(exporting);
    await ordinaryExportFinalCleanup.reached(
      exporting,
      "ordinary export final cleanup",
    );
    const resetting = client.callTool({
      name: "reset_investigation",
      arguments: {},
    });
    pending.push(resetting);
    await client.ping();
    expect(cleanupAttempts).toBe(1);
    expect(session.immutableEvidenceBundle()).toEqual(before);
    ordinaryExportFinalCleanup.release();
    expect(parseMcpToolError(await exporting)).toMatchObject({
      error: { code: "cleanup_incomplete" },
    });
    expect(parseMcpToolError(await resetting)).toMatchObject({
      error: {
        code: "cleanup_incomplete",
        details: { resources: [retainedOutput?.directory] },
      },
    });
    expect(cleanupAttempts).toBe(2);
    expect(
      parseEvidenceBundle(JSON.parse(await readFile(exportPath, "utf8"))),
    ).toEqual(before);
    expect(await currentBundle(client)).toEqual(before);

    const saveReset = await client.callTool({
      name: "reset_investigation",
      arguments: { save_path: checkpointPath, overwrite: true },
    });
    expect(parseMcpToolError(saveReset)).toMatchObject({
      error: { code: "cleanup_incomplete" },
    });
    expect(cleanupAttempts).toBe(3);
    expect((await readFile(checkpointPath)).equals(checkpointBytes)).toBe(true);
    expect(await currentBundle(client)).toEqual(before);

    processCleanupAllowed = false;
    const mixed = await client.callTool({
      name: "reset_investigation",
      arguments: {},
    });
    expect(parseMcpToolError(mixed)).toMatchObject({
      error: {
        code: "cleanup_incomplete",
        details: { resources: [processRoot, retainedOutput?.directory] },
      },
    });
    expect(cleanupAttempts).toBe(4);
    expect(await currentBundle(client)).toEqual(before);

    cleanupAllowed = true;
    const processRemaining = await client.callTool({
      name: "reset_investigation",
      arguments: {},
    });
    expect(parseMcpToolError(processRemaining)).toMatchObject({
      error: {
        code: "cleanup_incomplete",
        details: { resources: [processRoot] },
      },
    });
    expect(cleanupAttempts).toBe(5);
    expect(await currentBundle(client)).toEqual(before);

    processCleanupAllowed = true;
    expect(
      (await call(client, "reset_investigation")).structuredContent,
    ).toEqual({
      result: {
        cleared_evidence_records: before.records.length,
        cleared_unknown_revisions: before.unknowns.length,
        cleared_unknown_heads: 1,
        retained_target: false,
      },
    });
    expect(cleanupAttempts).toBe(5);
    expect(await currentBundle(client)).toEqual(createEvidenceBundle([]));
    await call(client, "import_evidence_bundle", { path: exportPath });
    const restoredPath = join(root, "restored.json");
    await call(client, "export_evidence_bundle", { path: restoredPath });
    expect(
      parseEvidenceBundle(JSON.parse(await readFile(restoredPath, "utf8"))),
    ).toEqual(before);
    expect(createClient).not.toHaveBeenCalled();
  } finally {
    cleanupAllowed = true;
    processCleanupAllowed = true;
    ordinaryExportFinalCleanup.release();
    await Promise.allSettled(pending);
    close.mockRestore();
    retryProcess.mockRestore();
  }
});
