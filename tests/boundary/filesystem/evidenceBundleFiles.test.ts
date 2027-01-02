import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { getHeapStatistics } from "node:v8";

import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { withArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import { createArtifactInspection } from "../../../src/domain/artifactInspection.js";

import {
  authenticateOwnedEvidenceBundleValue,
  readEvidenceBundle,
  readEvidenceImport,
  readImmutableEvidenceBundle,
  writeEvidenceBundle,
} from "../../../src/application/EvidenceBundleFiles.js";
import { publishEvidenceDelivery } from "../../../src/application/EvidenceBundleCommands.js";
import { EvidenceLedger } from "../../../src/application/investigation/EvidenceLedger.js";
import {
  snapshotBinding,
  snapshotTarget,
} from "../../../src/domain/analysisSnapshot.js";
import {
  ANALYSIS_SNAPSHOT_PROFILE,
  ANALYSIS_SNAPSHOT_TARGET,
} from "../../../src/domain/analysisSnapshot.fixture.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { OwnedStagedOutput } from "../../../src/filesystem/OwnedStagedOutput.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  createEvidence,
  parseEvidence,
  withEvidenceCallerInputPath,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { writeTextParts } from "../../../src/resources/TextFileWrite.js";
import { failFileReadAfterAbort } from "../../support/failFileReadAfterAbort.js";
import { holdFirstFileRead } from "../../support/holdFirstFileRead.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { JsonInputPhysicalReadFailure } from "../../../src/application/JsonInputFile.js";
import {
  createEvidenceBundle,
  createImmutableEvidenceBundle,
  parseEvidenceBundle,
  serializeEvidenceBundle,
  isImmutableEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { analysisViewLayoutEvidence } from "../../fixtures/analysisView.js";
import { CliOutcome } from "../../../src/cliLogging.js";
import {
  publishCliAnalysisEvidence,
  publishCliEvidenceOutcome,
} from "../../../src/cli/analysisEvidenceDelivery.js";
import { EMPTY_PROCESS_CAPTURE_EXAMPLE } from "../../../src/domain/process/processCaptureExample.js";
import { PROCESS_PROVIDER } from "../../../src/domain/process/processEvidenceProvider.js";
import * as processCaptureParsing from "../../../src/domain/process/processCaptureParsing.js";
import type { JsonValue } from "../../../src/domain/jsonValue.js";
import { interceptFileCloses } from "../../support/interceptFileCloses.js";

vi.mock("node:v8", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:v8")>();
  return {
    ...actual,
    getHeapStatistics: vi.fn(actual.getHeapStatistics),
  };
});

const bundle = (result = true) =>
  createEvidenceBundle([
    createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      { operation: "health", parameters: {}, result },
    ),
  ]);

it("uses current heap headroom after a cooperative bundle scan", async () => {
  const source = createEvidenceBundle([
    createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "headroom_fixture",
        parameters: {},
        result: { rows: Array.from({ length: 8192 }, (_, index) => index) },
      },
    ),
  ]);
  const heap = getHeapStatistics();
  const heapStats = vi.mocked(getHeapStatistics);
  let available = heap.total_available_size;
  heapStats.mockImplementation(() => ({
    ...heap,
    total_available_size: available,
  }));
  const concurrentAllocation = setImmediate().then(() => {
    available = 0;
  });
  try {
    const admitted = await authenticateOwnedEvidenceBundleValue(
      source,
      "bundle.json",
      {
        operation: "import_evidence_bundle",
        signal: new AbortController().signal,
      },
    );
    expect(admitted).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        operation: "import_evidence_bundle",
        resource: "memory",
        reportedLimits: { available_heap_bytes: 0 },
      },
    });
  } finally {
    await concurrentAllocation;
    heapStats.mockRestore();
  }
});

it("reports the import operation when snapshot input exceeds available headroom", async () => {
  const root = await createTestTempDirectory("rea-snapshot-import-headroom-");
  const path = join(root, "history.json");
  const evidence = createEvidence(
    ANALYSIS_SNAPSHOT_TARGET,
    ANALYSIS_SNAPSHOT_PROFILE.provider,
    { operation: "historical", parameters: {}, result: "x".repeat(512 * 1024) },
  );
  const bundle = createEvidenceBundle([evidence]);
  const encoded = JSON.stringify({
    target: snapshotTarget(ANALYSIS_SNAPSHOT_TARGET),
    binding: snapshotBinding(ANALYSIS_SNAPSHOT_PROFILE),
    entries: [],
    workflow_entries: [],
    evidence_bundle: bundle,
  });
  await writeFile(path, encoded);

  const heap = getHeapStatistics();
  const heapStats = vi.mocked(getHeapStatistics);
  heapStats.mockReturnValue({ ...heap, total_available_size: 0 });
  try {
    expect(
      await withArtifactResourceScope((resources) =>
        readEvidenceImport(path, { snapshot: true }, undefined, resources),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        operation: "import_evidence_bundle",
        resource: "memory",
        reportedLimits: { input_path: path, available_heap_bytes: 0 },
      },
    });
  } finally {
    heapStats.mockRestore();
  }
  expect(
    await withArtifactResourceScope((resources) =>
      readEvidenceImport(path, { snapshot: true }, undefined, resources),
    ),
  ).toEqual({ ok: true, value: bundle });
  expect(await readFile(path, "utf8")).toBe(encoded);
});

it.each(["cycle", "accessor"] as const)(
  "rejects an unowned bundle containing a %s before estimating or publishing it",
  async (malformation) => {
    const root = await createTestTempDirectory("rea-malformed-checkpoint-");
    const path = join(root, "caller-selected.json");
    const original = Buffer.from(
      "The caller's previous checkpoint remains intact.\n",
    );
    await writeFile(path, original);
    const value = bundle();
    const record = value.records[0];
    if (record === undefined) throw new Error("Expected the fixture record");
    const getter = vi.fn(() => {
      throw new Error("Malformed bundle accessors must never be invoked");
    });
    if (malformation === "cycle") {
      const cycle: Record<string, JsonValue> = {};
      cycle.self = cycle;
      record.normalized_result = cycle;
    } else {
      Object.defineProperty(record, "normalized_result", {
        get: getter,
        enumerable: true,
        configurable: true,
      });
    }
    expect(await writeBundle(value, path, true)).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceIntegrityError" },
    });
    expect(getter).not.toHaveBeenCalled();
    expect((await readFile(path)).equals(original)).toBe(true);
    expect(await readdir(root)).toEqual(["caller-selected.json"]);
  },
);

it("admits the live process-payload validation working set before writing an owned checkpoint", async () => {
  const root = await createTestTempDirectory(
    "rea-owned-process-checkpoint-memory-",
  );
  const path = join(root, "caller-selected.json");
  const original = Buffer.from(
    "The caller's previous checkpoint remains intact.\n",
  );
  await writeFile(path, original);
  const capture = createEvidence(
    unknownTarget("not-observed"),
    PROCESS_PROVIDER,
    {
      predicateType: "rea.process-capture",
      operation: "capture_process_scenario",
      parameters: {},
      result: EMPTY_PROCESS_CAPTURE_EXAMPLE,
      confidence: "observed",
      authority: "controlled-replay",
    },
    { immutable: true },
  );
  const ledger = new EvidenceLedger();
  expect(ledger.record(capture).ok).toBe(true);
  const owned = ledger.immutableBundle();
  expect(isImmutableEvidenceBundle(owned)).toBe(true);
  const retained = ledger.forAnalysis(capture.evidence_id);
  const statistics = ledger.statistics();
  const heap = getHeapStatistics();
  const parser = vi.spyOn(processCaptureParsing, "safeParseProcessCapture");
  const publication = vi.spyOn(
    OwnedStagedOutput.prototype,
    "assertReadyForPublication",
  );
  vi.mocked(getHeapStatistics).mockReturnValue({
    ...heap,
    total_available_size: 0,
  });
  try {
    const refused = await withArtifactResourceScope((resources) =>
      writeEvidenceBundle(
        owned,
        path,
        true,
        resources,
        undefined,
        "reset_investigation",
      ),
    );
    expect(refused).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        operation: "reset_investigation",
        resource: "memory",
        reportedLimits: { input_path: path, available_heap_bytes: 0 },
      },
    });
    expect(parser).not.toHaveBeenCalled();
    expect(publication).not.toHaveBeenCalled();
    expect((await readFile(path)).equals(original)).toBe(true);
    expect(await readdir(root)).toEqual(["caller-selected.json"]);
    expect(ledger.statistics()).toEqual(statistics);
    expect(ledger.forAnalysis(capture.evidence_id)).toBe(retained);
  } finally {
    vi.mocked(getHeapStatistics).mockReset();
    parser.mockRestore();
    publication.mockRestore();
  }

  const published = await withArtifactResourceScope((resources) =>
    writeEvidenceBundle(
      owned,
      path,
      true,
      resources,
      undefined,
      "reset_investigation",
    ),
  );
  expect(published).toMatchObject({ ok: true, value: { path } });
  expect(await readEvidenceBundle(path)).toEqual({ ok: true, value: owned });
  expect(ledger.statistics()).toEqual(statistics);
});

it("preserves tagged refusal JSON without interpreting Evidence-shaped fields", async () => {
  const root = await createTestTempDirectory("rea-refused-delivery-");
  const refusal = {
    code: "unreadable_output",
    evidence_id: "caller-selected diagnostic",
    normalized_result: { partial: true },
  };
  const { value: delivered } = await publishCliEvidenceOutcome(
    new CliOutcome(refusal, { kind: "command" }),
    {
      operation: "inspect_artifact",
      signal: new AbortController().signal,
      detail: "summary",
      evidenceOutput: join(root, "refused.json"),
    },
  );
  expect(delivered).toEqual(refusal);
  expect(await readdir(root)).toEqual([]);
});

it("merges CLI identities for repeated inspection sources", async () => {
  const root = await createTestTempDirectory("rea-repeated-delivery-");
  const input = join(root, "input.txt");
  await writeFile(input, "artifact contents");
  const inventory = await inventoryArtifact(input);
  const source = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventory,
    },
  );
  const inspection = createArtifactInspection(source);
  const complete = withEvidenceCallerInputPath(
    createEvidence(unknownTarget("not-observed"), source.provider, {
      operation: "inspect_artifact",
      parameters: {},
      result: {
        ...inspection,
        substeps: [...inspection.substeps, ...inspection.substeps],
      },
    }),
    "./selected",
  );
  const path = join(root, "cli.json");
  const { value: delivered } = await publishCliAnalysisEvidence(
    { ok: true, value: complete },
    {
      operation: "inspect_artifact",
      signal: new AbortController().signal,
      detail: "complete",
      evidenceOutput: path,
      sourceEvidence: [withEvidenceCallerInputPath(complete, "./old"), source],
    },
  );
  expect(delivered).toEqual(complete);
  const saved = await readEvidenceBundle(path);
  if (!saved.ok) throw saved.error;
  expect(saved.value.records).toHaveLength(2);
  expect(
    saved.value.records.find(
      (record) => record.evidence_id === complete.evidence_id,
    )?.caller_input_path,
  ).toBe("./selected");
});

it("retains a malformed artifact parent and refuses its publication", async () => {
  const root = await createTestTempDirectory("rea-malformed-delivery-");
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    { operation: "inspect_artifact", parameters: {}, result: {} },
  );
  const { value: cli } = await publishCliAnalysisEvidence(
    { ok: true, value: evidence },
    {
      operation: "inspect_artifact",
      signal: new AbortController().signal,
      detail: "complete",
      evidenceOutput: join(root, "cli.json"),
    },
  );
  expect(cli).toMatchObject({
    details: {
      partial_observation: evidence,
      source_closure: {
        publication: "not_published",
        complete: false,
        collection_failure: "Error",
        records: [],
        omitted_count: 0,
        omitted: [],
        recovery: expect.stringContaining(
          "this invocation retains nothing after exit",
        ),
      },
    },
  });
  expect(await readdir(root)).toEqual([]);
});

it.each([undefined, "../selected-link/./artifact"])(
  "keeps same-invocation caller input on delivered summary and saved parent (%s)",
  async (callerInputPath) => {
    const root = await createTestTempDirectory("rea-delivery-input-path-");
    const path = join(root, "bundle.json");
    const original = analysisViewLayoutEvidence();
    const parent =
      callerInputPath === undefined
        ? original
        : withEvidenceCallerInputPath(original, callerInputPath, {
            operations_path: "./query 雪.graphql",
          });
    const { value: output } = await publishCliAnalysisEvidence(
      { ok: true, value: parent },
      {
        operation: parent.operation,
        signal: new AbortController().signal,
        detail: "summary",
        evidenceOutput: path,
      },
    );
    const delivered = parseEvidence((output as { summary: unknown }).summary);
    expect(delivered.caller_input_path).toBe(callerInputPath);
    expect(delivered.caller_input_paths).toEqual(parent.caller_input_paths);
    expect(delivered.evidence_links).toContain(parent.evidence_id);
    expect(original.caller_input_path).toBeUndefined();
    const saved = await readEvidenceBundle(path);
    if (!saved.ok) throw saved.error;
    const savedParent = saved.value.records.find(
      (record) => record.evidence_id === parent.evidence_id,
    );
    expect(savedParent?.caller_input_path).toBe(callerInputPath);
    expect(savedParent?.caller_input_paths).toEqual(parent.caller_input_paths);
  },
);

it("cancels a bundle read before opening its selected path", async () => {
  const root = await createTestTempDirectory("rea-bundle-pre-cancel-");
  const controller = new AbortController();
  const reason = new Error("cancel before bundle read");
  controller.abort(reason);
  const result = await readEvidenceBundle(
    join(root, "missing.json"),
    controller.signal,
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisCancelledError",
      operation: "import_evidence_bundle",
    },
  });
  if (result.ok) throw new Error("Expected cancelled bundle read");
  expect(result.error.cause).toBe(reason);
  expect(await readdir(root)).toEqual([]);
});

it("preserves the caller cancellation reason during an active bundle read", async () => {
  const root = await createTestTempDirectory("rea-bundle-read-cancel-");
  const path = join(root, "bundle.json");
  await writeFile(path, JSON.stringify(bundle()));
  const reader = await holdFirstFileRead(path);
  const controller = new AbortController();
  const reason = new JsonInputPhysicalReadFailure(
    new Error("stop bundle import"),
  );
  try {
    const pending = readImmutableEvidenceBundle(path, controller.signal);
    await reader.reached(pending, "first file read");
    controller.abort(reason);
    reader.release();
    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "import_evidence_bundle",
      },
    });
    if (result.ok) throw new Error("Expected cancelled bundle read");
    expect(result.error.cause).toBe(reason);
  } finally {
    controller.abort(reason);
    reader.release();
    vi.restoreAllMocks();
  }
});

it("keeps the physical null read cause after cancellation", async () => {
  const root = await createTestTempDirectory("rea-bundle-late-io-");
  const path = join(root, "bundle.json");
  await writeFile(path, JSON.stringify(bundle()));
  const controller = new AbortController();
  await failFileReadAfterAbort(
    path,
    controller,
    new Error("later abort"),
    null,
  );
  try {
    const result = await readEvidenceBundle(path, controller.signal);
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceFileError", reason: "io", path },
    });
    if (result.ok) throw new Error("Expected physical JSON read failure");
    expect(result.error.cause).toBeNull();
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps identical physical and cancellation reasons distinct", async () => {
  const root = await createTestTempDirectory("rea-bundle-identical-abort-");
  const path = join(root, "bundle.json");
  await writeFile(path, JSON.stringify(bundle()));
  const controller = new AbortController();
  const physical = new JsonInputPhysicalReadFailure(
    Object.assign(new Error("physical EIO"), { code: "EIO" }),
  );
  await failFileReadAfterAbort(path, controller, physical, physical);
  try {
    const result = await readImmutableEvidenceBundle(path, controller.signal);
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceFileError", reason: "io" },
    });
    if (result.ok) throw new Error("Expected physical JSON read failure");
    expect(result.error.cause).toBe(physical);
  } finally {
    vi.restoreAllMocks();
  }
});

it("preserves the failed-close owner when import is also cancelled", async () => {
  const root = await createTestTempDirectory("rea-import-cancel-cleanup-");
  const path = join(root, "bundle.json");
  await writeFile(path, JSON.stringify(bundle()));
  const controller = new AbortController();
  const cleanupCause = new Error("fixture close failure");
  const cancellationReason = new JsonInputPhysicalReadFailure(
    new Error("opaque cancellation reason"),
  );
  let owner: OwnedFileHandle | undefined;
  const resources = new ArtifactResourceScope();
  const close = interceptFileCloses(async ({ owner: file }) => {
    owner = file;
    controller.abort(cancellationReason);
    throw cleanupCause;
  });
  try {
    const result = await readImmutableEvidenceBundle(
      path,
      controller.signal,
      resources,
    );
    if (result.ok) throw new Error("Expected failed finalization");
    expect(result.error).toMatchObject({
      _tag: "EvidenceFileError",
      cleanupIncomplete: true,
      cleanupPrimary: {
        _tag: "AnalysisCancelledError",
        cause: cancellationReason,
      },
    });
    expect(owner?.handle.fd).toBeGreaterThanOrEqual(0);
    close.mockRestore();
    await resources.close();
    expect(owner?.handle.fd).toBe(-1);
    expect(result.error.cleanupIncomplete).toBe(false);
  } finally {
    close.mockRestore();
    await resources.close();
  }
  expect(await readEvidenceBundle(path)).toMatchObject({ ok: true });
});

describe("evidence bundle export cancellation", () => {
  it("retains the completed parent and exact reason when delivery is cancelled before publication", async () => {
    const root = await createTestTempDirectory("rea-delivery-cancel-");
    const parent = analysisViewLayoutEvidence();
    const controller = new AbortController();
    const reason = new Error("cancel before bundle publication");
    controller.abort(reason);
    const result = await publishParent(
      parent,
      join(root, "bundle.json"),
      controller.signal,
    );
    if (result.ok) throw new Error("Cancelled delivery reported success");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: parent.operation,
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cancelled",
      details: { operation: parent.operation },
    });
    expect(result.error.cause).toBe(reason);
    expect(result.error.partialObservation).toBe(parent);
    expect(await readdir(root)).toEqual([]);
  });

  it("does not inspect the path or advance a source cancelled before writing", async () => {
    const root = await createTestTempDirectory("rea-export-pre-cancel-");
    const controller = new AbortController();
    controller.abort();
    let advanced = false;
    function* parts() {
      advanced = true;
      yield "unused";
    }
    expect(
      await writeParts(parts(), join(root, "missing", "bundle.json"), false, {
        signal: controller.signal,
        operation: "export_evidence_bundle",
      }),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "export_evidence_bundle",
        cause: controller.signal.reason,
      },
    });
    expect(advanced).toBe(false);
    expect(await readdir(root)).toEqual([]);
    expect(
      await writeBundle(
        bundle(),
        join(root, "bundle.json"),
        false,
        controller.signal,
      ),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        cause: controller.signal.reason,
      },
    });
    expect(await readdir(root)).toEqual([]);
  });

  it.each([false, true])(
    "closes a cancelled source and preserves the destination (overwrite: %s)",
    async (overwrite) => {
      const root = await createTestTempDirectory("rea-export-cancel-");
      const path = join(root, "bundle.json");
      if (overwrite) await writeFile(path, "original");
      const controller = new AbortController();
      const cancellationReason = new Error("cancel staged publication");
      let closed = false;
      let continued = false;
      function* parts() {
        try {
          yield "staged partial data";
          controller.abort(cancellationReason);
          yield "cancelled data";
          continued = true;
          yield "unreachable";
        } finally {
          closed = true;
        }
      }
      expect(
        await writeParts(parts(), path, overwrite, {
          signal: controller.signal,
          operation: "export_evidence_bundle",
        }),
      ).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisCancelledError",
          operation: "export_evidence_bundle",
          cause: cancellationReason,
        },
      });
      expect(closed).toBe(true);
      expect(continued).toBe(false);
      expect(await readdir(root)).toEqual(overwrite ? ["bundle.json"] : []);
      if (overwrite) expect(await readFile(path, "utf8")).toBe("original");
      expect(await writeBundle(bundle(), path, overwrite)).toMatchObject({
        ok: true,
      });
      expect(await readEvidenceBundle(path)).toEqual({
        ok: true,
        value: bundle(),
      });
    },
  );

  it("does not publish when cancellation arrives at source exhaustion", async () => {
    const root = await createTestTempDirectory("rea-export-final-cancel-");
    const path = join(root, "bundle.json");
    await writeFile(path, "original");
    const controller = new AbortController();
    function* parts() {
      yield "complete replacement";
      controller.abort();
    }
    expect(
      await writeParts(parts(), path, true, {
        signal: controller.signal,
        operation: "export_evidence_bundle",
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisCancelledError" } });
    expect(await readFile(path, "utf8")).toBe("original");
    expect(await readdir(root)).toEqual(["bundle.json"]);
  });
});

it.each([1, 2])(
  "reports only unresolved cancellation cleanup after %s failed close attempts",
  async (failedAttempts) => {
    const root = await createTestTempDirectory("rea-delivery-cleanup-retry-");
    const parent = analysisViewLayoutEvidence();
    const controller = new AbortController();
    const reason = new Error("cancel before bundle publication");
    const cleanupCause = new Error("fixture staged-output close failure");
    const ready = OwnedStagedOutput.prototype.assertReadyForPublication;
    const close = OwnedStagedOutput.prototype.close;
    let owner: OwnedStagedOutput | undefined;
    let attempts = 0;
    const publication = vi
      .spyOn(OwnedStagedOutput.prototype, "assertReadyForPublication")
      .mockImplementationOnce(async function (this: OwnedStagedOutput, staged) {
        await ready.call(this, staged);
        controller.abort(reason);
      });
    const cleanup = vi
      .spyOn(OwnedStagedOutput.prototype, "close")
      .mockImplementation(async function (this: OwnedStagedOutput) {
        owner = this;
        if (++attempts <= failedAttempts) throw cleanupCause;
        await close.call(this);
      });
    try {
      const result = await publishParent(
        parent,
        join(root, "bundle.json"),
        controller.signal,
      );
      if (result.ok) throw new Error("Cancelled delivery reported success");
      expect(attempts).toBe(2);
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.partialObservation).toBe(parent);
      expect(result.error.cause).toBe(reason);
      expect(result.error.cleanupPrimary).toMatchObject({
        operation: parent.operation,
      });
      expect(result.error.cleanupPrimary?.cause).toBe(reason);
      expect(result.error.cleanup?.reason).toBe(cleanupCause.message);
      const incomplete = failedAttempts === 2;
      expect(result.error.cleanupIncomplete).toBe(incomplete);
      expect(result.error.cleanupResources).toEqual(
        incomplete ? [owner?.directory] : [],
      );
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: incomplete ? "cleanup_incomplete" : "cancelled",
        details: { operation: parent.operation },
      });
      expect((await readdir(root)).map((entry) => join(root, entry))).toEqual(
        incomplete ? [owner?.directory] : [],
      );
    } finally {
      publication.mockRestore();
      cleanup.mockRestore();
      await owner?.close();
    }
  },
);

const publishParent = (parent: Evidence, path: string, signal: AbortSignal) =>
  publishEvidenceDelivery({
    bundle: createImmutableEvidenceBundle([parent]),
    complete: parent,
    delivered: parent,
    outputPath: path,
    operation: parent.operation,
    signal,
  });

const writeBundle = (
  value: ReturnType<typeof bundle>,
  path: string,
  overwrite: boolean,
  signal?: AbortSignal,
) =>
  withArtifactResourceScope((resources) =>
    writeEvidenceBundle(value, path, overwrite, resources, signal),
  );

const writeParts = (
  parts: Iterable<string>,
  path: string,
  overwrite: boolean,
  cancellation?: {
    readonly signal: AbortSignal;
    readonly operation: string;
  },
) =>
  withArtifactResourceScope((resources) =>
    writeTextParts(parts, path, overwrite, resources, cancellation),
  );

it.each([
  { overwrite: false, retryFails: false },
  { overwrite: true, retryFails: true },
])(
  "cancels an export waiting for earlier staged cleanup (overwrite: $overwrite, retry fails: $retryFails)",
  async ({ overwrite, retryFails }) => {
    const root = await createTestTempDirectory("rea-export-admission-cancel-");
    const earlier = join(root, "earlier.json");
    const destination = join(root, "cancelled.json");
    const peer = join(root, "peer.json");
    if (overwrite) await writeFile(destination, "caller-owned contents");
    const value = createEvidenceBundle([]);
    const resources = new ArtifactResourceScope();
    const admission = vi.spyOn(resources, "run");
    const retry = phaseGate();
    const controller = new AbortController();
    const reason = new Error("cancel queued Evidence export");
    const pending: Promise<unknown>[] = [];
    const originalClose = OwnedStagedOutput.prototype.close;
    const close = vi
      .spyOn(OwnedStagedOutput.prototype, "close")
      .mockRejectedValueOnce(new Error("earlier staged cleanup failed"))
      .mockImplementationOnce(async function (this: OwnedStagedOutput) {
        await retry.hold();
        if (retryFails) throw new Error("earlier staged cleanup remains busy");
        await originalClose.call(this);
      });
    try {
      const first = await writeEvidenceBundle(value, earlier, false, resources);
      if (first.ok)
        throw new Error("Expected an earlier retained staging owner");
      const [stage] = resources.cleanupResources;
      expect(stage).toBeDefined();
      expect(first.error.cleanupResources).toEqual([stage]);
      const before = (await readdir(root)).sort();

      const live = writeEvidenceBundle(value, peer, false, resources);
      pending.push(live);
      await retry.reached(live, "earlier staged output cleanup retry");
      const cancelled = writeEvidenceBundle(
        value,
        destination,
        overwrite,
        resources,
        controller.signal,
      );
      pending.push(cancelled);
      await expect.poll(() => admission.mock.calls.length).toBe(3);
      controller.abort(reason);
      expect(
        await Promise.race([
          cancelled,
          setImmediate("still waiting for earlier staged cleanup"),
        ]),
      ).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisCancelledError",
          operation: "export_evidence_bundle",
          cause: reason,
          cleanupIncomplete: false,
        },
      });
      expect((await readdir(root)).sort()).toEqual(before);
      expect(resources.cleanupResources).toEqual([stage]);
      expect(close).toHaveBeenCalledTimes(2);

      retry.release();
      const liveResult = await live;
      if (retryFails) {
        if (liveResult.ok)
          throw new Error("Expected the live peer to report cleanup");
        expect(projectAnalysisError(liveResult.error)).toMatchObject({
          code: "cleanup_incomplete",
          details: {
            cleanup_reason: "earlier staged cleanup remains busy",
            resources: [stage],
          },
        });
        expect((await readdir(root)).sort()).toEqual(before);
        expect(resources.cleanupResources).toEqual([stage]);
        await resources.retryCleanup();
        expect(liveResult.error.cleanupIncomplete).toBe(false);
        expect(
          await writeEvidenceBundle(value, peer, false, resources),
        ).toMatchObject({
          ok: true,
          value: { path: peer },
        });
      } else {
        expect(liveResult).toMatchObject({ ok: true, value: { path: peer } });
      }
      expect(first.error.cleanupIncomplete).toBe(false);
      expect(resources.hasPending).toBe(false);
      expect(await readEvidenceBundle(earlier)).toEqual({ ok: true, value });
      expect(await readEvidenceBundle(peer)).toEqual({ ok: true, value });
      expect((await readdir(root)).sort()).toEqual(
        overwrite
          ? ["cancelled.json", "earlier.json", "peer.json"]
          : ["earlier.json", "peer.json"],
      );
      if (overwrite)
        expect(await readFile(destination, "utf8")).toBe(
          "caller-owned contents",
        );
    } finally {
      controller.abort();
      retry.release();
      await Promise.allSettled(pending);
      try {
        await resources.close();
      } finally {
        admission.mockRestore();
        close.mockRestore();
      }
    }
  },
);

describe("evidence bundle publication", () => {
  it("retains the committed bundle receipt when cancellation arrives during final cleanup", async () => {
    const root = await createTestTempDirectory(
      "rea-delivery-published-cancel-",
    );
    const path = join(root, "bundle.json");
    const parent = analysisViewLayoutEvidence();
    const controller = new AbortController();
    const reason = new Error("cancel after actual staged-output cleanup");
    const close = OwnedStagedOutput.prototype.close;
    const seam = vi
      .spyOn(OwnedStagedOutput.prototype, "close")
      .mockImplementationOnce(async function (this: OwnedStagedOutput) {
        await close.call(this);
        controller.abort(reason);
      });
    let result: Awaited<ReturnType<typeof publishParent>>;
    try {
      result = await publishParent(parent, path, controller.signal);
    } finally {
      seam.mockRestore();
    }
    if (result.ok) throw new Error("Cancelled delivery reported success");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    const bytes = await readFile(path);
    expect(result.error.diagnostics?.evidence_bundle).toEqual({
      path,
      bytes: bytes.length,
    });
    expect(result.error.partialObservation).toBe(parent);
    expect(
      parseEvidenceBundle(JSON.parse(bytes.toString("utf8"))).records[0]
        ?.evidence_id,
    ).toBe(parent.evidence_id);
    expect(await readdir(root)).toEqual(["bundle.json"]);
  });

  it.each([false, true])(
    "never publishes a partial streamed file (overwrite: %s)",
    async (overwrite) => {
      const root = await createTestTempDirectory("rea-stream-publication-");
      const path = join(root, "bundle.json");
      if (overwrite) await writeFile(path, "original");
      function* brokenParts() {
        yield "partial";
        throw new Error("Source stream failed");
      }
      expect(await writeParts(brokenParts(), path, overwrite)).toMatchObject({
        ok: false,
        error: { _tag: "EvidenceFileError", reason: "io" },
      });
      expect(await readdir(root)).toEqual(overwrite ? ["bundle.json"] : []);
      if (overwrite) expect(await readFile(path, "utf8")).toBe("original");
    },
  );

  it("counts complete Unicode bytes and publishes a private file", async () => {
    const root = await createTestTempDirectory("rea-stream-bytes-");
    const path = join(root, "bundle.json");
    const parts = ["雪", "😀", "\n"];
    expect(await writeParts(parts, path, false)).toEqual({
      ok: true,
      value: { path, bytes: Buffer.byteLength(parts.join("")) },
    });
    expect(await readFile(path, "utf8")).toBe(parts.join(""));
    if (process.platform !== "win32")
      expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
  it("allows only one simultaneous export without overwrite approval", async () => {
    const root = await createTestTempDirectory("rea-evidence-exclusive-");
    const path = join(root, "bundle.json");
    const candidates = [bundle(), bundle(false)];
    const results = await Promise.all(
      candidates.map((value) => writeBundle(value, path, false)),
    );
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.filter(({ ok }) => !ok)).toMatchObject([
      { ok: false, error: { _tag: "EvidenceFileError", reason: "exists" } },
    ]);
    const winner = candidates[results.findIndex(({ ok }) => ok)];
    expect(await readEvidenceBundle(path)).toEqual({
      ok: true,
      value: winner,
    });
    expect(await readdir(root)).toEqual(["bundle.json"]);
  });
});

it("reuses authenticated file snapshots while isolating mutable public reads", async () => {
  const directory = await createTestTempDirectory("rea-evidence-owned-");
  const path = join(directory, "bundle.json");
  const evidence = createEvidence(
    {
      path: "/local/observed-target",
      sha256: "a".repeat(64),
      format: "file",
    },
    { id: "fixture", name: "Fixture", version: "1" },
    { operation: "health", parameters: {}, result: { nested: [true] } },
  );
  const source = serializeEvidenceBundle(createEvidenceBundle([evidence]));
  await writeFile(path, source);
  const mutable = await readEvidenceBundle(path);
  if (!mutable.ok) throw mutable.error;
  expect(Object.isFrozen(mutable.value.records[0])).toBe(false);
  const loaded = await readImmutableEvidenceBundle(path);
  if (!loaded.ok) throw loaded.error;
  const record = loaded.value.records[0];
  if (record === undefined) throw new Error("Expected an imported record");
  expect(record).toEqual(evidence);
  expect(Object.isFrozen(loaded.value)).toBe(true);
  expect(Object.isFrozen(record.normalized_result)).toBe(true);
  expect(Reflect.set(record, "operation", "forged")).toBe(false);

  const ledger = new EvidenceLedger();
  const imported = ledger.import(loaded.value);
  if (!imported.ok) throw imported.error;
  expect(imported.value).toMatchObject({ recordsAdded: 1, changed: true });
  expect(ledger.forAnalysis(evidence.evidence_id)).toBe(record);
  const detached = ledger.get(evidence.evidence_id);
  if (detached === undefined) throw new Error("Expected a detached record");
  expect(Reflect.set(detached, "normalized_result", false)).toBe(true);
  expect(ledger.record(detached).ok).toBe(false);
  expect(ledger.export()).toEqual(loaded.value);
  expect(await readFile(path, "utf8")).toBe(source);
  ledger.clear();
});

it.skipIf(process.platform === "win32")(
  "rejects a regular-file parent traversal without writing to its lexical sibling",
  async () => {
    const directory = await createTestTempDirectory("rea-evidence-parent-");
    const blocker = join(directory, "file");
    await writeFile(blocker, "unchanged");
    const selected = `${blocker}/../bundle.json`;
    expect(await writeBundle(bundle(), selected, false)).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceFileError", path: selected },
    });
    expect(await readdir(directory)).toEqual(["file"]);
    expect(await readFile(blocker, "utf8")).toBe("unchanged");
    const corrected = join(directory, "bundle.json");
    expect(await writeBundle(bundle(), corrected, false)).toMatchObject({
      ok: true,
      value: { path: corrected },
    });
    expect(await readEvidenceBundle(corrected)).toEqual({
      ok: true,
      value: bundle(),
    });
  },
);

describe("evidence bundle process-capture payloads", () => {
  it("refuses a typed capture with a broken commitment before creating or replacing a file", async () => {
    const directory = await createTestTempDirectory(
      "rea-invalid-capture-bundle-",
    );
    const absent = join(directory, "new.json");
    const existing = join(directory, "existing.json");
    await writeFile(existing, "original");
    const capture = EMPTY_PROCESS_CAPTURE_EXAMPLE;
    const record = createEvidence(
      unknownTarget("not-observed"),
      PROCESS_PROVIDER,
      {
        predicateType: "rea.process-capture",
        operation: "capture_process_scenario",
        parameters: {},
        result: {
          ...capture,
          manifest: {
            ...capture.manifest,
            full_scenario_sha256: "0".repeat(64),
          },
        },
      },
    );
    const value = createEvidenceBundle([record]);
    const invalidCapture = expect.objectContaining({
      _tag: "EvidenceIntegrityError",
      userMessage: expect.stringContaining(
        `Process capture record ${record.evidence_id} has an invalid normalized_result`,
      ),
    });
    expect(await writeBundle(value, absent, false)).toEqual({
      ok: false,
      error: invalidCapture,
    });
    const rejected = await writeBundle(value, existing, true);
    if (rejected.ok) throw new Error("Expected invalid capture rejection");
    expect(rejected.error).toEqual(invalidCapture);
    expect(await readdir(directory)).toEqual(["existing.json"]);
    expect(await readFile(existing, "utf8")).toBe("original");

    await writeFile(existing, serializeEvidenceBundle(value));
    for (const read of [readEvidenceBundle, readImmutableEvidenceBundle]) {
      const loaded = await read(existing);
      if (loaded.ok) throw new Error("Expected invalid capture rejection");
      expect(projectAnalysisError(loaded.error)).toEqual(
        projectAnalysisError(rejected.error),
      );
    }
  });

  it("round trips mixed current, historical and foreign capture-related records", async () => {
    const directory = await createTestTempDirectory(
      "rea-capture-bundle-identity-",
    );
    const path = join(directory, "bundle.json");
    const capture = {
      operation: "capture_process_scenario",
      predicateType: "rea.process-capture",
      result: EMPTY_PROCESS_CAPTURE_EXAMPLE,
      parameters: {},
    };
    const subject = unknownTarget("not-observed");
    const value = createEvidenceBundle([
      createEvidence(subject, PROCESS_PROVIDER, capture),
      createEvidence(
        subject,
        { ...PROCESS_PROVIDER, name: "REA deterministic process harness" },
        capture,
      ),
      createEvidence(
        subject,
        { id: "foreign", name: "Foreign capture", version: "1" },
        {
          ...capture,
          operation: "historical_capture",
        },
      ),
      createEvidence(subject, PROCESS_PROVIDER, {
        ...capture,
        predicateType: "foreign.payload",
        result: {},
      }),
    ]);
    expect(await writeBundle(value, path, false)).toMatchObject({ ok: true });
    for (const read of [readEvidenceBundle, readImmutableEvidenceBundle])
      expect(await read(path)).toEqual({ ok: true, value });
  });
});

it.each([true, false])(
  "refuses symlink exports in both overwrite modes (target exists: %s)",
  async (targetExists) => {
    const directory = await createTestTempDirectory("rea-evidence-link-");
    const outside = join(directory, "outside");
    await mkdir(outside);
    const outsidePath = join(outside, "bundle.json");
    const encoded = serializeEvidenceBundle(bundle());
    if (targetExists) await writeFile(outsidePath, encoded);
    const link = join(directory, "escaped.json");
    await symlink(outsidePath, link);
    if (targetExists)
      expect(await readEvidenceBundle(link)).toMatchObject({
        ok: true,
        value: bundle(),
      });
    for (const overwrite of [false, true]) {
      expect(await writeBundle(bundle(), link, overwrite)).toMatchObject({
        ok: false,
        error: { _tag: "EvidenceFileError", reason: "not-file", path: link },
      });
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect((await readdir(directory)).sort()).toEqual([
        "escaped.json",
        "outside",
      ]);
      expect(await readdir(outside)).toEqual(
        targetExists ? ["bundle.json"] : [],
      );
      if (targetExists)
        expect(await readFile(outsidePath, "utf8")).toBe(encoded);
    }
  },
);

describe("evidence bundle filesystem adapter", () => {
  const suffixes = ["/", "/.", "/missing/.."];
  if (process.platform === "win32") suffixes.push("\\", "\\.", "\\missing\\..");
  it.each(suffixes)(
    "preserves the directory requirement of a missing output ending in %s",
    async (suffix) => {
      const directory = await createTestTempDirectory(
        "rea-evidence-directory-",
      );
      const selected = `${join(directory, "report.json")}${suffix}`;
      expect(await writeBundle(bundle(), selected, false)).toMatchObject({
        ok: false,
        error: {
          _tag: "EvidenceFileError",
          reason: "not-file",
          path: selected,
        },
      });
      expect(await readdir(directory)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "writes a literal trailing backslash on POSIX",
    async () => {
      const directory = await createTestTempDirectory(
        "rea-evidence-backslash-",
      );
      const selected = join(directory, "report.json\\");
      const value = bundle();
      expect(await writeBundle(value, selected, false)).toMatchObject({
        ok: true,
        value: { path: selected },
      });
      expect(await readFile(selected, "utf8")).toBe(
        serializeEvidenceBundle(value),
      );
    },
  );

  it("round trips canonical bytes in a dot-prefixed directory and requires explicit overwrite", async () => {
    const root = await createTestTempDirectory("rea-evidence-");
    const directory = join(root, "..cache");
    await mkdir(directory);
    const path = join(directory, "bundle.json");
    const first = bundle();
    const replacement = bundle(false);
    const canonical = serializeEvidenceBundle(first);
    expect(await writeBundle(first, path, false)).toEqual({
      ok: true,
      value: { path, bytes: Buffer.byteLength(canonical) },
    });
    expect(await readFile(path, "utf8")).toBe(canonical);
    expect(await readEvidenceBundle(path)).toEqual({ ok: true, value: first });
    expect(await writeBundle(replacement, path, false)).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceFileError", reason: "exists" },
    });
    expect(await readFile(path, "utf8")).toBe(canonical);
    expect(await writeBundle(replacement, path, true)).toMatchObject({
      ok: true,
    });
    expect(await readEvidenceBundle(path)).toEqual({
      ok: true,
      value: replacement,
    });
    expect(await readdir(directory)).toEqual(["bundle.json"]);
  });

  it("reports a missing file or output directory with the selected path", async () => {
    const directory = await createTestTempDirectory("rea-evidence-");
    const absent = join(directory, "absent.json");
    const read = await readEvidenceBundle(absent);
    expect(read).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceFileError", reason: "missing", path: absent },
    });
    if (read.ok) throw new Error("Expected a missing-file failure");
    expect(projectAnalysisError(read.error)).toMatchObject({
      message: expect.stringContaining("does not exist at the selected path"),
      details: { operation: "read", reason: "missing", path: absent },
    });

    const orphan = join(directory, "absent", "bundle.json");
    const written = await writeBundle(bundle(), orphan, false);
    expect(written).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceFileError", reason: "missing", path: orphan },
    });
    if (written.ok) throw new Error("Expected a missing-directory failure");
    expect(projectAnalysisError(written.error).message).toContain(
      "output directory does not exist",
    );
  });

  it("rejects malformed JSON and tampered Evidence", async () => {
    const directory = await createTestTempDirectory("rea-evidence-");
    const malformed = join(directory, "malformed.json");
    await writeFile(malformed, "{");
    const invalid = await readEvidenceBundle(malformed);
    expect(invalid).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceFileError", reason: "invalid-json" },
    });

    if (invalid.ok) throw new Error("Expected malformed JSON rejection");
    expect(projectAnalysisError(invalid.error).message).toContain(
      "Repair or recreate",
    );

    const tampered = bundle();
    const tamperedPath = join(directory, "tampered.json");
    await writeFile(
      tamperedPath,
      JSON.stringify({
        ...tampered,
        records: [{ ...tampered.records[0], normalized_result: "changed" }],
      }),
    );
    expect(await readImmutableEvidenceBundle(tamperedPath)).toMatchObject({
      ok: false,
      error: {
        _tag: "EvidenceIntegrityError",
        userMessage: expect.stringContaining(
          "at records.0.evidence_id: Evidence semantic identifier does not match its record",
        ),
      },
    });
  });

  it("names schema mismatches that prevent bundle parsing", async () => {
    const directory = await createTestTempDirectory("rea-evidence-");
    const mismatched = join(directory, "mismatched.json");
    await writeFile(mismatched, JSON.stringify({ ...bundle(), records: {} }));
    expect(await readEvidenceBundle(mismatched)).toMatchObject({
      ok: false,
      error: {
        _tag: "EvidenceIntegrityError",
        userMessage: expect.stringContaining(
          "does not match the bundle schema at records:",
        ),
      },
    });
  });
});

describe("standalone Evidence bundle inputs", () => {
  it("classifies a record only after authenticating it", async () => {
    const directory = await createTestTempDirectory("rea-evidence-");
    const record = bundle().records[0];
    const single = join(directory, "record.json");
    await writeFile(single, JSON.stringify(record));
    expect(await readEvidenceBundle(single)).toMatchObject({
      ok: false,
      error: {
        _tag: "EvidenceFileError",
        reason: "wrong-kind",
        path: single,
        detectedKind: "evidence-record",
        userMessage: expect.stringContaining(String(record?.evidence_id)),
      },
    });

    const tamperedRecord = join(directory, "tampered-record.json");
    await writeFile(
      tamperedRecord,
      JSON.stringify({ ...record, normalized_result: "changed" }),
    );
    expect(await readEvidenceBundle(tamperedRecord)).toMatchObject({
      ok: false,
      error: {
        _tag: "EvidenceIntegrityError",
        userMessage: expect.stringContaining(
          "does not match the bundle schema",
        ),
      },
    });
  });
});
