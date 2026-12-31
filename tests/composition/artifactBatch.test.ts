import { EventEmitter } from "node:events";
import { readFile, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { expect, it, vi, onTestFinished } from "vitest";
import { expectRemoved } from "../support/expectRemoved.js";
import type { AnalysisError } from "../../src/domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  cancelledBy,
} from "../../src/domain/analysisErrorCore.js";
import { analysisErrorWithCancellation } from "../../src/domain/analysisErrorCancellation.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import { InternalInvariantError } from "../../src/domain/internalInvariant.js";
import { directAnalysisCleanupFailure } from "../../src/application/DirectAnalysisCleanup.js";
import { ProviderCleanupError } from "../../src/domain/providerCleanupError.js";
import { createEvidence } from "../../src/domain/evidence.js";
import { unknownTarget } from "../../src/domain/targetIdentity.js";
import type { ArtifactResourceScope } from "../../src/resources/index.js";
import { createDeferred } from "../fixtures/deferred.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createSingleEntryZip } from "../fixtures/zipNames.js";
import { createDirectAnalysis } from "../../src/composition/directAnalysis.js";
import {
  commandCancellationStatus,
  withCommandCancellation,
} from "../../src/cli/commandCancellation.js";
import { directFailureProjection } from "../../src/cli/directAnalysisFailure.js";
import {
  artifactBatchConcurrencySchema,
  artifactBatchManifestSchema,
} from "../../src/domain/artifactBatchManifest.js";
import { err, ok } from "../../src/domain/result.js";
import {
  createArtifactBatchHost,
  runArtifactBatch,
} from "../../src/application/artifacts/ArtifactBatch.js";

const manifest = artifactBatchManifestSchema.parse({
  items: ["a", "b", "c"].map((path) => ({ id: path, path })),
});
const evidence = createEvidence(
  unknownTarget("not-observed"),
  { id: "fixture", name: "Fixture", version: "1" },
  { operation: "inspect_artifact", parameters: {}, result: "文".repeat(32000) },
);

const batchFixture = () => {
  const host = createArtifactBatchHost();
  const space = vi.spyOn(host, "statfs");
  const controller = new AbortController();
  const retainCleanup = vi.fn((scope: ArtifactResourceScope) => {
    onTestFinished(() => scope.close());
  });
  const options = {
    host,
    concurrency: artifactBatchConcurrencySchema.parse(1),
    signal: controller.signal,
    retainCleanup,
    inspect: vi.fn(async () => ok(evidence)),
  };
  return {
    options,
    controller,
    space,
    directory: () => space.mock.calls[0]?.[0]?.toString(),
  };
};

it("bounds independent inspections and keeps the manifest order across faster failures", async () => {
  const root = await createTestTempDirectory("rea-artifact-batch-");
  const archive = join(root, "valid.zip");
  const missing = join(root, "missing.zip");
  const invalid = join(root, "invalid.zip");
  await writeFile(archive, await createSingleEntryZip("member.txt"));
  await writeFile(invalid, "not an archive");
  const items = [
    { id: "slow", path: archive },
    { id: "missing", path: missing },
    { id: "invalid", path: invalid },
  ];
  const analysis = createDirectAnalysis({});
  const gate = createDeferred<void>();
  const finished: string[] = [];
  let active = 0;
  let peak = 0;
  const outcome = await runArtifactBatch(
    artifactBatchManifestSchema.parse({ items }),
    {
      concurrency: artifactBatchConcurrencySchema.parse(2),
      signal: new AbortController().signal,
      retainCleanup: vi.fn(),
      inspect: async (path, parameters, signal, selection) => {
        peak = Math.max(peak, ++active);
        try {
          if (path === archive) await gate.promise;
          const result = await analysis.runProviderAnalysis(
            path,
            "inspect_artifact",
            parameters,
            undefined,
            signal,
            selection,
          );
          return result.ok ? result : err(directFailureProjection(result));
        } finally {
          active--;
          finished.push(path);
          if (path === invalid) gate.resolve();
        }
      },
    },
  );
  expect(peak).toBe(2);
  expect(active).toBe(0);
  expect(finished).toEqual([missing, invalid, archive]);
  if (!outcome.ok) throw outcome.error;
  expect(outcome.value).toMatchObject({
    summary: { total: 3, succeeded: 1, failed: 2 },
    items: [
      { ...items[0], status: "ok", result: { operation: "inspect_artifact" } },
      {
        ...items[1],
        status: "error",
        error: { code: "target_unavailable", category: "unavailable" },
      },
      {
        ...items[2],
        status: "error",
        error: { category: "unsupported_target" },
      },
    ],
  });
});

it("reports rejected and cancelled inspections without dispatching pending items", async () => {
  const { options, controller, directory } = batchFixture();
  const paths: string[] = [];
  const outcome = await runArtifactBatch(manifest, {
    ...options,
    inspect: async (path) => {
      paths.push(path);
      if (path === "b") controller.abort();
      throw new Error("reader failed");
    },
  });
  await expectRemoved(directory());
  if (!outcome.ok) throw outcome.error;
  const report = outcome.value;
  expect(paths).toEqual(["a", "b"]);
  expect(report.summary).toEqual({ total: 3, succeeded: 0, failed: 3 });
  expect(report.items[2]).toMatchObject({
    id: "c",
    status: "error",
    error: { code: "cancelled" },
  });
});

it("stages completed Evidence before the next inspection and removes the ordered records", async () => {
  const { options, directory } = batchFixture();
  let staged: unknown;
  const outcome = await runArtifactBatch(manifest, {
    ...options,
    inspect: async (path) => {
      const root = directory();
      if (path === "b" && root !== undefined)
        staged = JSON.parse(await readFile(join(root, "0.json"), "utf8"));
      return ok(evidence);
    },
  });
  await expectRemoved(directory());
  if (!outcome.ok) throw outcome.error;
  expect(staged).toEqual({
    id: "a",
    path: "a",
    status: "ok",
    result: evidence,
  });
  expect(outcome.value.items[0]).toEqual(staged);
  const first = outcome.value.items[0];
  if (first?.status !== "ok") throw new Error("Expected staged Evidence");
  expect(first.result).not.toBe(evidence);
  expect(outcome.value.items.map(({ id }) => id)).toEqual(["a", "b", "c"]);
});

it("retains completed Evidence when the next staging write runs out of space", async () => {
  const { options, directory } = batchFixture();
  const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  vi.spyOn(options.host, "writeFile")
    .mockImplementationOnce(writeFile)
    .mockRejectedValueOnce(full);
  const outcome = await runArtifactBatch(manifest, options);
  await expectRemoved(directory());
  expect(options.inspect).toHaveBeenCalledTimes(2);
  if (outcome.ok) throw new Error("Expected staging failure");
  expect(outcome.error).toBeInstanceOf(AnalysisOutputError);
  expect(outcome.error.cause).toBe(full);
  expect(outcome.error.partialObservation).toEqual({
    summary: { total: 3, succeeded: 2, failed: 0 },
    items: [
      { id: "a", path: "a", status: "ok", result: evidence },
      { id: "b", path: "b", status: "ok", result: evidence },
    ],
  });
});

it("retains in-flight inspection results when a peer worker fails staging without dispatching more items", async () => {
  const { options, directory } = batchFixture();
  const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  const peerGate = createDeferred<void>();
  const writeFailed = createDeferred<void>();
  const peerStarted = createDeferred<void>();
  vi.spyOn(options.host, "writeFile").mockImplementationOnce(async () => {
    await peerStarted.promise;
    writeFailed.resolve();
    throw full;
  });
  const inspect = vi.fn(async (path: string) => {
    if (path === "b") {
      peerStarted.resolve();
      await writeFailed.promise;
      await peerGate.promise;
      return ok(evidence);
    }
    return ok(evidence);
  });
  const running = runArtifactBatch(manifest, {
    ...options,
    concurrency: artifactBatchConcurrencySchema.parse(2),
    inspect,
  });
  await writeFailed.promise;
  peerGate.resolve();
  const outcome = await running;
  await expectRemoved(directory());
  expect(inspect).toHaveBeenCalledTimes(2);
  if (outcome.ok) throw new Error("Expected staging failure");
  expect(outcome.error).toBeInstanceOf(AnalysisOutputError);
  expect(outcome.error.cause).toBe(full);
  expect(outcome.error.partialObservation).toEqual({
    summary: { total: 3, succeeded: 2, failed: 0 },
    items: [
      { id: "a", path: "a", status: "ok", result: evidence },
      { id: "b", path: "b", status: "ok", result: evidence },
    ],
  });
});

const expectRetainedFirstRecord = async (
  error: AnalysisError,
  root: string | undefined,
  summary: { total: number; succeeded: number; failed: number },
) => {
  if (root === undefined) throw new Error("Expected staging directory");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  if (!(error instanceof AnalysisOutputError)) throw error;
  const file = join(root, "0.json");
  const projected = projectAnalysisError(error, "invocation");
  expect(projected.retryable).toBe(false);
  expect(projected.details).not.toHaveProperty("provider_diagnostics");
  expect(projected.details?.diagnostics).toMatchObject({
    retained_stage: {
      directory: root,
      summary,
      unreadable_records: [{ index: 0, id: "a", path: "a", staged_file: file }],
    },
  });
  expect(projected.details?.diagnostics).not.toHaveProperty(
    "retained_stage.unread_records",
  );
  expect(error.remediationAction).toContain(root);
  expect(projected.remediation.action).toContain(
    "details.diagnostics.retained_stage.unreadable_records",
  );
  expect(projected.remediation.action).not.toContain("unread_records");
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    id: "a",
    path: "a",
    status: "ok",
    result: evidence,
  });
};

it("keeps the staging error and later readable records when recovery encounters invalid JSON and cancellation", async () => {
  const { options, controller, directory } = batchFixture();
  const writeError = new Error("write failed");
  vi.spyOn(options.host, "writeFile")
    .mockImplementationOnce(writeFile)
    .mockImplementationOnce(writeFile)
    .mockRejectedValueOnce(writeError);
  vi.spyOn(options.host, "readFile").mockImplementationOnce(async (path) => {
    const data = await readFile(path);
    controller.abort();
    return Buffer.concat([Buffer.from("\uFEFF"), data]);
  });
  const outcome = await runArtifactBatch(manifest, {
    ...options,
    inspect: async (path) => {
      if (path === "b") throw new Error("reader failed");
      return ok(evidence);
    },
  });
  if (outcome.ok) throw new Error("Expected staging failure");
  const summary = { total: 3, succeeded: 2, failed: 1 };
  await expectRetainedFirstRecord(outcome.error, directory(), summary);
  expect(outcome.error.cause).toBe(writeError);
  expect(outcome.error.secondaryFailures).toMatchObject([
    { cause: controller.signal.reason },
  ]);
  expect(outcome.error.partialObservation).toMatchObject({
    summary,
    items: [
      { id: "b", path: "b", status: "error" },
      { id: "c", path: "c", status: "ok" },
    ],
  });
});

it("retains unread staged records on disk with recovery info when heap headroom drops after staging", async () => {
  const { options, directory } = batchFixture();
  const writes = vi.spyOn(options.host, "writeFile");
  const reads = vi.spyOn(options.host, "readFile");
  const remove = vi.spyOn(options.host, "rm");
  const heap = options.host.getHeapStatistics();
  vi.spyOn(options.host, "getHeapStatistics").mockImplementation(() =>
    writes.mock.calls.length === manifest.items.length
      ? { ...heap, total_available_size: 10 * 1024 * 1024 }
      : heap,
  );
  const outcome = await runArtifactBatch(manifest, options);
  const root = directory();
  if (root === undefined) throw new Error("Expected staging directory");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  expect(reads).toHaveBeenCalledTimes(1);
  expect(remove).not.toHaveBeenCalled();
  expect(options.retainCleanup).not.toHaveBeenCalled();
  if (outcome.ok) throw new Error("Expected heap constraint failure");
  expect(outcome.error).toBeInstanceOf(AnalysisResourceConstraintError);
  if (!(outcome.error instanceof AnalysisResourceConstraintError))
    throw outcome.error;
  expect(outcome.error).toMatchObject({
    resource: "memory",
    cleanupIncomplete: false,
    partialObservation: {
      summary: { total: 3, succeeded: 3, failed: 0 },
      items: [{ id: "a", status: "ok" }],
    },
    diagnostics: {
      retained_stage: {
        directory: root,
        summary: { total: 3, succeeded: 3, failed: 0 },
        unread_records: [
          { index: 1, id: "b", path: "b", staged_file: join(root, "1.json") },
          { index: 2, id: "c", path: "c", staged_file: join(root, "2.json") },
        ],
      },
    },
  });
  expect(outcome.error.remediationAction).toContain(root);
  const projected = projectAnalysisError(outcome.error, "invocation");
  expect(projected.retryable).toBe(false);
  expect(projected.remediation.action).toContain(root);
  expect(projected.remediation.action).toContain(
    "details.diagnostics.retained_stage.unread_records",
  );
  expect(projected.details?.diagnostics).not.toHaveProperty(
    "retained_stage.unreadable_records",
  );
  expect(projected.details).not.toHaveProperty("provider_diagnostics");
  expect(JSON.parse(await readFile(join(root, "1.json"), "utf8"))).toEqual({
    id: "b",
    path: "b",
    status: "ok",
    result: evidence,
  });
  expect(JSON.parse(await readFile(join(root, "2.json"), "utf8"))).toEqual({
    id: "c",
    path: "c",
    status: "ok",
    result: evidence,
  });
});

it("retains the staging directory and reports unreadable records when heap drops mid-readback after an earlier read error", async () => {
  const { options, directory } = batchFixture();
  const readError = Object.assign(new Error("read failed"), { code: "EIO" });
  const heap = options.host.getHeapStatistics();
  let readCalls = 0;
  vi.spyOn(options.host, "readFile").mockImplementation(async (path) => {
    readCalls++;
    if (readCalls === 1) throw readError;
    return readFile(path);
  });
  vi.spyOn(options.host, "getHeapStatistics").mockImplementation(() =>
    readCalls >= 2 ? { ...heap, total_available_size: 10 * 1024 * 1024 } : heap,
  );
  const outcome = await runArtifactBatch(manifest, options);
  const root = directory();
  if (root === undefined) throw new Error("Expected staging directory");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  if (outcome.ok) throw new Error("Expected readback failure");
  expect(outcome.error).toBeInstanceOf(AnalysisOutputError);
  expect(outcome.error.cause).toBe(readError);
  expect(outcome.error.partialObservation).toEqual({
    summary: { total: 3, succeeded: 3, failed: 0 },
    items: [{ id: "b", path: "b", status: "ok", result: evidence }],
  });
  expect(outcome.error.diagnostics).toMatchObject({
    retained_stage: {
      directory: root,
      summary: { total: 3, succeeded: 3, failed: 0 },
      unread_records: [
        { index: 2, id: "c", path: "c", staged_file: join(root, "2.json") },
      ],
      unreadable_records: [
        { index: 0, id: "a", path: "a", staged_file: join(root, "0.json") },
      ],
    },
  });
  expect(outcome.error.secondaryFailures).toMatchObject([
    { resource: "memory" },
  ]);
  const projected = projectAnalysisError(outcome.error, "invocation");
  expect(projected.details).not.toHaveProperty("provider_diagnostics");
  expect(projected.retryable).toBe(false);
  expect(projected.remediation.action).toContain(
    "details.diagnostics.retained_stage.unread_records",
  );
  expect(projected.remediation.action).toContain(
    "details.diagnostics.retained_stage.unreadable_records",
  );
  expect(JSON.parse(await readFile(join(root, "2.json"), "utf8"))).toEqual({
    id: "c",
    path: "c",
    status: "ok",
    result: evidence,
  });
});

it("retains every unread staged record on disk even when none fit in heap during recovery", async () => {
  const { options, directory } = batchFixture();
  const writes = vi.spyOn(options.host, "writeFile");
  const reads = vi.spyOn(options.host, "readFile");
  const heap = options.host.getHeapStatistics();
  vi.spyOn(options.host, "getHeapStatistics").mockImplementation(() =>
    writes.mock.calls.length === manifest.items.length
      ? { ...heap, total_available_size: 1024 }
      : heap,
  );
  const outcome = await runArtifactBatch(manifest, options);
  const root = directory();
  if (root === undefined) throw new Error("Expected staging directory");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  expect(reads).not.toHaveBeenCalled();
  if (outcome.ok) throw new Error("Expected heap constraint failure");
  expect(outcome.error.partialObservation).toBeUndefined();
  expect(outcome.error.diagnostics).toMatchObject({
    retained_stage: {
      directory: root,
      summary: { total: 3, succeeded: 3, failed: 0 },
      unread_records: [
        { index: 0, id: "a", path: "a", staged_file: join(root, "0.json") },
        { index: 1, id: "b", path: "b", staged_file: join(root, "1.json") },
        { index: 2, id: "c", path: "c", staged_file: join(root, "2.json") },
      ],
    },
  });
  expect(JSON.parse(await readFile(join(root, "0.json"), "utf8"))).toEqual({
    id: "a",
    path: "a",
    status: "ok",
    result: evidence,
  });
});

it("marks capacity failures non-retryable and retains unread staged records when heap drops during recovery", async () => {
  const { options, space, directory } = batchFixture();
  space.mockResolvedValue({
    ...(await statfs(tmpdir())),
    bsize: 128 * 1024,
    bavail: 1,
  });
  const heap = options.host.getHeapStatistics();
  let heapChecks = 0;
  vi.spyOn(options.host, "getHeapStatistics").mockImplementation(() => {
    heapChecks++;
    return heapChecks >= 3 ? { ...heap, total_available_size: 1024 } : heap;
  });
  const outcome = await runArtifactBatch(manifest, options);
  const root = directory();
  if (root === undefined) throw new Error("Expected staging directory");
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  if (outcome.ok) throw new Error("Expected capacity constraint failure");
  const projected = projectAnalysisError(outcome.error, "invocation");
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    retry_class: "change_first",
    details: {
      resource: "capacity",
      diagnostics: {
        retained_stage: {
          directory: root,
          unread_records: [
            { index: 0, id: "a", path: "a", staged_file: join(root, "0.json") },
          ],
        },
      },
      secondary_failures: [{ code: "resource_constraint" }],
    },
  });
  expect(projected.remediation.action).toContain(root);
});

it("cleans up the staging directory if an InternalInvariantError interrupts recovery after an unread record", async () => {
  const { options, directory } = batchFixture();
  const writes = vi.spyOn(options.host, "writeFile");
  const heap = options.host.getHeapStatistics();
  let heapAfterStage = 0;
  vi.spyOn(options.host, "getHeapStatistics").mockImplementation(() => {
    if (writes.mock.calls.length < manifest.items.length) return heap;
    heapAfterStage++;
    return heapAfterStage <= 2 ? { ...heap, total_available_size: 1024 } : heap;
  });
  vi.spyOn(options.host, "readFile").mockRejectedValueOnce(
    new InternalInvariantError("unexpected invariant breach"),
  );
  await expect(runArtifactBatch(manifest, options)).rejects.toBeInstanceOf(
    InternalInvariantError,
  );
  await expectRemoved(directory());
});

it("does not double-count earlier records when live heap shrinks during healthy report readback", async () => {
  const { options, directory } = batchFixture();
  const writes = vi.spyOn(options.host, "writeFile");
  const reads = vi.spyOn(options.host, "readFile");
  const heap = options.host.getHeapStatistics();
  vi.spyOn(options.host, "getHeapStatistics").mockImplementation(() => {
    if (writes.mock.calls.length < manifest.items.length) return heap;
    return {
      ...heap,
      total_available_size:
        reads.mock.calls.length === 0 ? 30 * 1024 * 1024 : 10 * 1024 * 1024,
    };
  });
  const outcome = await runArtifactBatch(manifest, options);
  await expectRemoved(directory());
  if (!outcome.ok) throw outcome.error;
  expect(outcome.value.items.map(({ id }) => id)).toEqual(["a", "b", "c"]);
});

it("refuses cumulative UTF-8 output before staging the record that exceeds heap headroom", async () => {
  const { options, directory } = batchFixture();
  const writes = vi.spyOn(options.host, "writeFile");
  vi.spyOn(options.host, "getHeapStatistics").mockReturnValue({
    ...options.host.getHeapStatistics(),
    total_available_size: 10 * 1024 * 1024,
  });
  const outcome = await runArtifactBatch(manifest, options);
  await expectRemoved(directory());
  expect(outcome).toMatchObject({
    ok: false,
    error: {
      resource: "memory",
      reportedLimits: { available_heap_bytes: 10 * 1024 * 1024 },
      partialObservation: {
        summary: { total: 3, succeeded: 2, failed: 0 },
        items: [
          { id: "a", status: "ok" },
          { id: "b", status: "ok" },
        ],
      },
    },
  });
  expect(options.inspect).toHaveBeenCalledTimes(2);
  expect(writes).toHaveBeenCalledTimes(1);
});

it("reserves disk blocks across workers and drains active inspections before cleanup", async () => {
  const { options, space, directory } = batchFixture();
  space.mockResolvedValue({
    ...(await statfs(tmpdir())),
    bsize: 128 * 1024,
    bavail: 1,
  });
  const gate = createDeferred<void>();
  const finished: string[] = [];
  const remove = vi.spyOn(options.host, "rm");
  let removedEarly = false;
  const outcome = await runArtifactBatch(manifest, {
    ...options,
    concurrency: artifactBatchConcurrencySchema.parse(2),
    inspect: async (path) => {
      if (path === "a") {
        await gate.promise;
        await setImmediate();
        removedEarly = remove.mock.calls.length > 0;
      }
      if (path === "c") gate.resolve();
      finished.push(path);
      return ok(evidence);
    },
  });
  await expectRemoved(directory());
  expect(outcome).toMatchObject({
    ok: false,
    error: {
      resource: "capacity",
      partialObservation: {
        summary: { total: 3, succeeded: 3, failed: 0 },
        items: [
          { id: "a", status: "ok" },
          { id: "b", status: "ok" },
          { id: "c", status: "ok" },
        ],
      },
    },
  });
  expect(finished).toEqual(["b", "c", "a"]);
  expect(removedEarly).toBe(false);
});

const completedReport = {
  summary: { total: 3, succeeded: 3, failed: 0 },
  items: manifest.items.map(({ id, path }) => ({
    id,
    path,
    status: "ok",
    result: evidence,
  })),
};

it("retains later staged Evidence in manifest order when the first read fails", async () => {
  const { options, directory } = batchFixture();
  const readError = Object.assign(new Error("read failed"), { code: "EIO" });
  vi.spyOn(options.host, "readFile").mockRejectedValueOnce(readError);
  const outcome = await runArtifactBatch(manifest, options);
  if (outcome.ok) throw new Error("Expected readback failure");
  await expectRetainedFirstRecord(
    outcome.error,
    directory(),
    completedReport.summary,
  );
  expect(outcome.error.cause).toBe(readError);
  expect(outcome.error.partialObservation).toEqual({
    summary: completedReport.summary,
    items: completedReport.items.slice(1),
  });
});

it("keeps sibling Evidence when cancellation is secondary to the last inspection failure", async () => {
  const { options, controller, directory } = batchFixture();
  const outcome = await runArtifactBatch(
    { items: manifest.items.slice(0, 2) },
    {
      ...options,
      inspect: async (path, _, signal) => {
        if (path === "a") return ok(evidence);
        const failure = new AnalysisOutputError(
          "inspect_artifact",
          "reader failed",
        );
        controller.abort();
        const result = err(
          analysisErrorWithCancellation(
            failure,
            cancelledBy("inspect_artifact", signal),
          ),
        );
        const cleanup = new ProviderCleanupError("rea", ["binary-session"], {});
        return err(
          directFailureProjection(
            directAnalysisCleanupFailure(result, cleanup),
          ),
        );
      },
    },
  );
  await expectRemoved(directory());
  if (!outcome.ok) throw outcome.error;
  expect(outcome.value).toMatchObject({
    summary: { total: 2, succeeded: 1, failed: 1 },
    items: [
      { id: "a", path: "a", status: "ok", result: evidence },
      {
        id: "b",
        path: "b",
        status: "error",
        error: {
          code: "cleanup_incomplete",
          details: {
            execution_failure: "unreadable_output",
            reason: "reader failed",
            secondary_failures: [{ code: "cancelled" }],
          },
        },
      },
    ],
  });
});

it("retains all Evidence as a cancellation when the last inspection succeeds after abort", async () => {
  const { options, controller, directory } = batchFixture();
  const outcome = await runArtifactBatch(manifest, {
    ...options,
    inspect: async (path) => {
      if (path === "c") controller.abort();
      return ok(evidence);
    },
  });
  await expectRemoved(directory());
  if (outcome.ok) throw new Error("Expected batch cancellation");
  expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
  expect(outcome.error.partialObservation).toEqual(completedReport);
});

it("retains every staged record in manifest order when cancellation arrives during readback", async () => {
  const { options, controller, directory } = batchFixture();
  const reads = vi
    .spyOn(options.host, "readFile")
    .mockImplementationOnce(async (path) => {
      const data = await readFile(path);
      controller.abort();
      return data;
    });
  const outcome = await runArtifactBatch(manifest, options);
  await expectRemoved(directory());
  if (outcome.ok) throw new Error("Expected readback cancellation");
  expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
  expect(outcome.error).toMatchObject({
    operation: "batch-artifacts",
    cause: controller.signal.reason,
    cleanupIncomplete: false,
  });
  expect(outcome.error.partialObservation).toEqual(completedReport);
  expect(reads).toHaveBeenCalledTimes(manifest.items.length);
  expect(options.retainCleanup).not.toHaveBeenCalled();
});

it("retains the completed report when cancellation arrives during successful cleanup", async () => {
  const { options, controller, directory } = batchFixture();
  vi.spyOn(options.host, "rm").mockImplementationOnce(async (path, flags) => {
    controller.abort();
    await rm(path, flags);
  });
  const outcome = await runArtifactBatch(manifest, options);
  await expectRemoved(directory());
  if (outcome.ok) throw new Error("Expected cleanup cancellation");
  expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
  expect(outcome.error.cleanupIncomplete).toBe(false);
  expect(outcome.error.partialObservation).toEqual(completedReport);
});

it("delivers SIGINT queued as removal settles before the command drops its listener", async () => {
  const { options, directory } = batchFixture();
  const interrupts = new EventEmitter();
  vi.spyOn(options.host, "rm").mockImplementationOnce(async (path, flags) => {
    await rm(path, flags);
    globalThis.setImmediate(() => interrupts.emit("SIGINT"));
  });
  const outcome = await withCommandCancellation(
    (signal) => runArtifactBatch(manifest, { ...options, signal }),
    interrupts,
  );
  await expectRemoved(directory());
  if (outcome.ok) throw new Error("Expected queued cleanup cancellation");
  expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
  expect(outcome.error.partialObservation).toEqual(completedReport);
  expect(commandCancellationStatus(outcome)).toBe(130);
});

it.each([false, true])(
  "retains the completed report and retries failed cleanup with cancellation=%s",
  async (cancel) => {
    const { options, controller, directory } = batchFixture();
    vi.spyOn(options.host, "rm").mockImplementationOnce(async () => {
      if (cancel) controller.abort();
      throw new Error("busy");
    });
    const outcome = await runArtifactBatch(manifest, options);
    if (outcome.ok) throw new Error("Expected cleanup failure");
    const { error } = outcome;
    expect(error.cleanupIncomplete).toBe(true);
    expect(error.cleanupResources).toEqual([directory()]);
    if (cancel) {
      expect(error.cleanupPrimary).toBeInstanceOf(AnalysisCancelledError);
      expect(error.cleanupPrimary?.cause).toBe(controller.signal.reason);
    } else {
      expect(error).toBeInstanceOf(ProviderCleanupError);
    }
    expect(error.partialObservation).toEqual(completedReport);
    await options.retainCleanup.mock.calls[0]?.[0].close();
    await expectRemoved(directory());
    expect(error.cleanupIncomplete).toBe(false);
    if (cancel)
      expect(error.cleanupPrimary?.partialObservation).toBe(
        error.partialObservation,
      );
  },
);

it("retains the stage for retry when writing fails and cancellation arrives during failed cleanup", async () => {
  const { options, controller, directory } = batchFixture();
  const writeError = new Error("write failed");
  vi.spyOn(options.host, "writeFile").mockRejectedValueOnce(writeError);
  const remove = vi
    .spyOn(options.host, "rm")
    .mockImplementationOnce(async () => {
      controller.abort();
      throw new Error("busy");
    });
  const outcome = await runArtifactBatch(manifest, options);
  const scope = options.retainCleanup.mock.calls[0]?.[0];
  if (outcome.ok || !scope) throw new Error("Expected pending cleanup");
  expect(remove).toHaveBeenCalledTimes(1);
  expect(scope.cleanupResources).toEqual([directory()]);
  expect(outcome.error.cleanupIncomplete).toBe(true);
  expect(outcome.error.cleanupPrimary?.cause).toBe(writeError);
  expect(outcome.error.cleanupPrimary?.secondaryFailures).toMatchObject([
    { cause: controller.signal.reason, _tag: "AnalysisCancelledError" },
  ]);
  expect(outcome.error.partialObservation).toEqual({
    summary: { total: 3, succeeded: 1, failed: 0 },
    items: [completedReport.items[0]],
  });
  await scope.close();
  expect(remove).toHaveBeenCalledTimes(2);
  await expectRemoved(directory());
  expect(scope.hasPending).toBe(false);
  expect(outcome.error.cleanupIncomplete).toBe(false);
});
