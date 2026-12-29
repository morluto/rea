import { unknownTarget } from "../../domain/targetIdentity.js";
import { createHash, type Hash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  analysisViewCaptureEvidence,
  analysisViewNativeEvidence,
} from "../../../tests/fixtures/analysisView.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { JsonInputPhysicalReadFailure } from "../JsonInputFile.js";
import { failFileReadAfterAbort } from "../../../tests/support/failFileReadAfterAbort.js";
import { holdFirstFileRead } from "../../../tests/support/holdFirstFileRead.js";
import { createEvidence } from "../../domain/evidence.js";
import { readEvidence } from "../../domain/evidenceValidation.js";
import { isImmutableJsonSnapshot } from "../../domain/immutableJson.js";
import { ok } from "../../domain/result.js";
import { createEvidenceBundle } from "../../domain/evidenceBundle.js";
import {
  readEvidenceFileSource,
  shareEvidenceFileSource,
} from "./evidenceFileSource.js";
import { EvidenceFileError } from "../../domain/evidenceErrors.js";

describe("evidence-file source reads", () => {
  it("stops authenticating a standalone Evidence file on cancellation", async () => {
    const path = join(
      await createTestTempDirectory("rea-evidence-file-auth-cancel-"),
      "evidence.json",
    );
    const marker = "standalone-evidence-row-";
    const source = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: "inspect_fixture",
        parameters: {},
        result: {
          rows: Array.from(
            { length: 2048 },
            (_, index) => `${marker}${String(index)}-${"x".repeat(512)}`,
          ),
        },
      },
    );
    await writeFile(path, JSON.stringify(source));
    const reason = new Error("cancel during standalone Evidence verification");
    const readAndMeasure = async (cancel: boolean) => {
      const controller = new AbortController();
      const prototype = Object.getPrototypeOf(createHash("sha256")) as Hash;
      const update = prototype.update;
      let authentication: Hash | undefined;
      let interrupt: ReturnType<typeof setImmediate> | undefined;
      let bytes = 0;
      const scan = vi.spyOn(prototype, "update").mockImplementation(function (
        this: Hash,
        data,
        encoding,
      ) {
        if (
          authentication === undefined &&
          typeof data === "string" &&
          data.includes(marker)
        ) {
          authentication = this;
          if (cancel) interrupt = setImmediate(() => controller.abort(reason));
        }
        if (this === authentication && typeof data === "string")
          bytes += Buffer.byteLength(data);
        return update.call(this, data, encoding);
      });
      try {
        const result = await readEvidenceFileSource(path, {
          signal: controller.signal,
        });
        return { result, bytes };
      } finally {
        scan.mockRestore();
        if (interrupt !== undefined) clearImmediate(interrupt);
      }
    };
    const interrupted = await readAndMeasure(true);
    const retry = await readAndMeasure(false);
    expect.soft(interrupted.result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", cause: reason },
    });
    expect(interrupted.bytes).toBeGreaterThan(0);
    expect(interrupted.bytes).toBeLessThan(retry.bytes);
    expect(retry.result).toMatchObject({
      ok: true,
      value: { evidence_id: source.evidence_id },
    });
    if (retry.result.ok)
      expect(isImmutableJsonSnapshot(retry.result.value)).toBe(true);
  });

  it("uses one authenticated bundle for a pair of selections and reads again for a new request", async () => {
    const root = await createTestTempDirectory("rea-shared-evidence-file-");
    const path = join(root, "bundle.json");
    const left = analysisViewNativeEvidence();
    const right = analysisViewCaptureEvidence();
    await writeFile(path, JSON.stringify(createEvidenceBundle([left, right])));
    const readShared = shareEvidenceFileSource(path);
    const selectedLeft = await readShared(path, {}, left.evidence_id, {
      operation: "compare_artifacts",
      path: ["left"],
    });
    if (!selectedLeft.ok) throw selectedLeft.error;
    expect(selectedLeft.value.evidence_id).toBe(left.evidence_id);

    await writeFile(path, JSON.stringify(createEvidenceBundle([left])));
    const selectedRight = await readShared(path, {}, right.evidence_id, {
      operation: "compare_artifacts",
      path: ["right"],
      resolveSelected: (record, lookup) => {
        expect(lookup(left.evidence_id)).toBe(selectedLeft.value);
        return ok(record);
      },
    });
    if (!selectedRight.ok) throw selectedRight.error;
    expect(selectedRight.value.evidence_id).toBe(right.evidence_id);

    const independentlySelected = await shareEvidenceFileSource(path)(
      path,
      {},
      right.evidence_id,
      { operation: "compare_artifacts", path: ["right"] },
    );
    expect(independentlySelected).toMatchObject({
      ok: false,
      error: { issues: [{ path: ["right", "evidence_id"] }] },
    });
  });

  it("owns immutable authentication proofs for selected records and related bundle parents", async () => {
    const root = await createTestTempDirectory("rea-evidence-file-proof-");
    const single = join(root, "single.json");
    const source = analysisViewNativeEvidence();
    const related = analysisViewCaptureEvidence();
    await writeFile(single, JSON.stringify(source));
    const selected = await readEvidenceFileSource(single);
    if (!selected.ok) throw selected.error;
    expect(isImmutableJsonSnapshot(selected.value)).toBe(true);
    const checked = readEvidence(selected.value);
    if (!checked.ok) throw checked.error;
    expect(checked.value).toBe(selected.value);

    const bundle = join(root, "bundle.json");
    await writeFile(
      bundle,
      JSON.stringify(createEvidenceBundle([source, related])),
    );
    let parentChecked = false;
    const fromBundle = await readEvidenceFileSource(
      bundle,
      {},
      source.evidence_id,
      {
        operation: "compare_artifacts",
        path: ["left"],
        resolveSelected: (record, lookup) => {
          const parent = lookup(related.evidence_id);
          if (parent === undefined)
            throw new Error("Missing admitted related record");
          expect(isImmutableJsonSnapshot(record)).toBe(true);
          expect(isImmutableJsonSnapshot(parent)).toBe(true);
          const authenticated = readEvidence(parent);
          if (!authenticated.ok) throw authenticated.error;
          expect(authenticated.value).toBe(parent);
          parentChecked = true;
          return ok(record);
        },
      },
    );
    if (!fromBundle.ok) throw fromBundle.error;
    expect(parentChecked).toBe(true);

    await writeFile(
      single,
      JSON.stringify({ ...source, normalized_result: { changed: true } }),
    );
    expect(await readEvidenceFileSource(single)).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceFileError", reason: "wrong-kind" },
    });

    await writeFile(single, JSON.stringify(source));
    const abortController = new AbortController();
    const abortReason = new Error("aborted during async resolveSelected");
    const cancelledAsync = await readEvidenceFileSource(
      single,
      { signal: abortController.signal },
      undefined,
      {
        operation: "compare_artifacts",
        path: ["left"],
        resolveSelected: async (record) => {
          abortController.abort(abortReason);
          await Promise.resolve();
          return ok(record);
        },
      },
    );
    expect(cancelledAsync).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "compare_artifacts",
        cause: abortReason,
      },
    });
  });

  it("refuses a cancelled request before reading and reads within the caller's resource scope", async () => {
    const controller = new AbortController();
    const reason = new JsonInputPhysicalReadFailure(
      new Error("opaque caller reason with physical-failure shape"),
    );
    controller.abort(reason);
    const cancelled = await readEvidenceFileSource(
      "/nonexistent/capture.json",
      {
        signal: controller.signal,
      },
    );
    expect(cancelled).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    if (cancelled.ok || !(cancelled.error instanceof AnalysisCancelledError))
      throw new Error("Expected cancelled analysis-view read");
    expect(cancelled.error.cause).toBe(reason);
    const path = join(
      await createTestTempDirectory("rea-evidence-file-source-"),
      "capture.json",
    );
    const parent = analysisViewCaptureEvidence();
    await writeFile(path, JSON.stringify(parent));
    const resources = new ArtifactResourceScope();
    const read = await readEvidenceFileSource(path, { resources });
    await resources.close();
    if (!read.ok) throw read.error;
    expect(read.value).toEqual(JSON.parse(JSON.stringify(parent)));
  });

  it("projects the selected or only record of an Evidence bundle file", async () => {
    const root = await createTestTempDirectory("rea-evidence-bundle-source-");
    const native = analysisViewNativeEvidence();
    const capture = analysisViewCaptureEvidence();
    const single = join(root, "single.json");
    await writeFile(single, JSON.stringify(createEvidenceBundle([native])));
    const only = await readEvidenceFileSource(single);
    if (!only.ok) throw only.error;
    expect(only.value.evidence_id).toBe(native.evidence_id);

    const several = join(root, "several.json");
    await writeFile(
      several,
      JSON.stringify(createEvidenceBundle([native, capture])),
    );
    const selected = await readEvidenceFileSource(
      several,
      {},
      capture.evidence_id,
    );
    if (!selected.ok) throw selected.error;
    expect(selected.value.evidence_id).toBe(capture.evidence_id);

    const ambiguous = await readEvidenceFileSource(several);
    expect(ambiguous).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: [{ path: ["source", "evidence_id"], reason: "invalid_value" }],
      },
    });
    if (ambiguous.ok) throw new Error("Expected an ambiguous bundle");
    expect(ambiguous.error.userMessage).toContain(native.evidence_id);
    expect(ambiguous.error.userMessage).toContain("analyze_function");
    const absent = "ev_" + "f".repeat(64);
    const missing = await readEvidenceFileSource(several, {}, absent);
    expect(missing).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        userMessage: expect.stringContaining(absent),
      },
    });

    const empty = join(root, "empty.json");
    await writeFile(empty, JSON.stringify(createEvidenceBundle([])));
    for (const named of [undefined, absent])
      expect(await readEvidenceFileSource(empty, {}, named)).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisInputError",
          userMessage: expect.stringContaining("holds no records"),
          remediationAction:
            "Select an Evidence file or bundle that holds a record.",
        },
      });

    const invalid = join(root, "invalid.json");
    await writeFile(invalid, JSON.stringify({ records: [{ hello: 1 }] }));
    expect(await readEvidenceFileSource(invalid)).toMatchObject({
      ok: false,
      error: {
        _tag: "EvidenceIntegrityError",
        userMessage: expect.stringContaining("Evidence bundle"),
      },
    });
  });
});

describe("evidence-file read failure provenance", () => {
  const abortReason = new Error("later abort");
  it.each([
    ["a null cause", null],
    ["the abort reason itself", abortReason],
  ])(
    "keeps a physical read failure with %s after an abort",
    async (_, cause) => {
      const root = await createTestTempDirectory("rea-view-late-io-");
      const path = join(root, "capture.json");
      await writeFile(path, JSON.stringify(analysisViewCaptureEvidence()));
      const controller = new AbortController();
      await failFileReadAfterAbort(path, controller, abortReason, cause);
      try {
        const result = await readEvidenceFileSource(path, {
          signal: controller.signal,
        });
        expect(result).toMatchObject({
          ok: false,
          error: { _tag: "EvidenceFileError", reason: "io", path },
        });
        if (result.ok) throw new Error("Expected physical JSON read failure");
        expect(result.error.cause).toBe(cause);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("does not treat a caller reason with physical-read shape as a physical read", async () => {
    const root = await createTestTempDirectory("rea-view-opaque-cancel-");
    const path = join(root, "capture.json");
    await writeFile(path, JSON.stringify(analysisViewCaptureEvidence()));
    const reader = await holdFirstFileRead(path);
    const controller = new AbortController();
    const reason = new JsonInputPhysicalReadFailure(
      new Error("opaque caller reason with physical-failure shape"),
    );
    try {
      const pending = readEvidenceFileSource(path, {
        signal: controller.signal,
      });
      await reader.reached(pending, "first file read");
      controller.abort(reason);
      reader.release();
      const result = await pending;
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisCancelledError",
          operation: "inspect_analysis_view",
          cause: reason,
        },
      });
      if (result.ok || !(result.error instanceof AnalysisCancelledError))
        throw new Error(
          "Expected caller cancellation, not physical I/O failure",
        );
      expect(result.error.cause).toBe(reason);
    } finally {
      controller.abort(reason);
      reader.release();
      vi.restoreAllMocks();
    }
  });
});

it("honors an explicit identity for a single-record Evidence file", async () => {
  const root = await createTestTempDirectory("rea-evidence-file-selection-");
  const path = join(root, "record.json");
  const record = analysisViewNativeEvidence();
  const other = analysisViewCaptureEvidence();
  await writeFile(path, JSON.stringify(record));
  expect(
    await readEvidenceFileSource(path, {}, record.evidence_id),
  ).toMatchObject({ ok: true });
  expect(
    await readEvidenceFileSource(path, {}, other.evidence_id),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [{ path: ["source", "evidence_id"] }],
    },
  });
});

it("keeps bundle-selection errors useful when operation labels exceed the reply budget", async () => {
  const root = await createTestTempDirectory("rea-evidence-file-labels-");
  const path = join(root, "records.json");
  const operation = '\u0000"'.repeat(50_000);
  const records = [1, 2].map((ordinal) =>
    createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation,
        parameters: {},
        result: { ordinal },
      },
    ),
  );
  await writeFile(path, JSON.stringify(createEvidenceBundle(records)));
  const read = await readEvidenceFileSource(path);
  expect(read).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
  if (read.ok) throw new Error("Expected a record-selection error");
  const encoded = JSON.stringify(read);
  expect(Buffer.byteLength(encoded, "utf8")).toBeLessThan(8192);
  for (const record of records)
    expect(read.error.userMessage).toContain(
      `${record.evidence_id} (operation omitted)`,
    );
  expect(encoded).not.toContain(operation);
});

describe("malformed Evidence file diagnostics (#8453)", () => {
  const readIssues = async (count: number) => {
    const root = await createTestTempDirectory("rea-evidence-issues-");
    const path = join(root, "invalid.json");
    const invalid = {
      ...analysisViewCaptureEvidence(),
      limitations: Array.from({ length: count }, (_, index) => index),
    };
    await writeFile(path, JSON.stringify(invalid));
    const result = await readEvidenceFileSource(path);
    if (
      result.ok ||
      !(result.error instanceof EvidenceFileError) ||
      !result.error.contentIssues
    )
      throw new Error("Expected file validation issues");
    expect(result.error).toMatchObject({
      _tag: "EvidenceFileError",
      reason: "wrong-kind",
      path,
    });
    return result.error.contentIssues;
  };

  it("keeps the typed file error and path with bounded diagnostics", async () => {
    const issues = await readIssues(16_384);
    expect(issues.length).toBeLessThan(1_000);
    expect(Buffer.byteLength(JSON.stringify(issues))).toBeLessThan(1 << 20);
    expect(issues).toContainEqual(
      expect.objectContaining({
        path: [],
        message: expect.stringContaining("validator issues were omitted"),
      }),
    );
  });

  it("projects every issue when they fit the budget", async () => {
    expect(await readIssues(3)).toEqual(
      [0, 1, 2].map((index) => ({
        path: ["limitations", index],
        reason: "invalid_type",
        expected: "string",
      })),
    );
  });
});
