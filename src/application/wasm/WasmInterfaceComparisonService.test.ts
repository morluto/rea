import { constants as bufferConstants } from "node:buffer";
import { expect, it, vi } from "vitest";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createEvidence, parseEvidence } from "../../domain/evidence.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { wasmInterfaceComparisonSchema } from "../../contracts/wasm/wasmComparisonContracts.js";
import { compareWasmInterfaces } from "./WasmInterfaceComparisonService.js";
import { retainAnalysisResultSources } from "../investigation/recordEvidenceSources.js";
import { err, ok } from "../../domain/result.js";
import { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import type { WasmInterface } from "../../domain/wasm/wasmInterface.js";
import {
  wasmArtifactFixture,
  wasmEvidenceFixture as evidence,
} from "../../../tests/fixtures/wasm/artifact.js";

const facts = (
  name: string,
  parameter: "i32" | "i64" = "i32",
): WasmInterface => ({
  state: "complete",
  issues: [],
  entries: [
    {
      direction: "export",
      module: null,
      name,
      kind: "func",
      index: 0,
      signature: { kind: "func", params: [parameter], results: [] },
      wat_form: `(export "${name}" (func 0))`,
      issue: null,
    },
  ],
});
const compare = async (
  left: ReturnType<typeof evidence>,
  right: ReturnType<typeof evidence>,
) => {
  const result = await compareWasmInterfaces({ left, right, scope: "both" });
  if (!result.ok) throw result.error;
  return wasmInterfaceComparisonSchema.parse(
    result.value.evidence.normalized_result,
  );
};

it("reports all five comparison states, including duplicate ambiguity and explicit selected scope", async () => {
  const left = facts("changed");
  const right = facts("changed", "i64");
  left.entries.push(
    ...facts("unchanged").entries,
    ...facts("removed").entries,
    ...facts("dup").entries,
    ...facts("dup").entries,
  );
  right.entries.push(
    ...facts("unchanged").entries,
    ...facts("added").entries,
    ...facts("dup").entries,
  );
  const report = await compare(evidence(left), evidence(right));
  expect(report.summary).toEqual({
    changed: 1,
    unchanged: 1,
    removed: 1,
    added: 1,
    unknown: 1,
  });
  expect(report.changes.find((c) => c.name === "dup")).toMatchObject({
    state: "unknown",
    left: [expect.anything(), expect.anything()],
    right: [expect.anything()],
  });
  const selected = await compareWasmInterfaces({
    left: evidence(left),
    right: evidence(right),
    scope: "imports",
  });
  if (!selected.ok) throw selected.error;
  expect(selected.value.evidence.normalized_result).toMatchObject({
    changes: [],
    coverage: "complete-within-inputs",
  });
});

it("withholds absence claims for historical or partial inventories and unsupported signatures", async () => {
  const known = facts("f");
  const absent = await compare(evidence(), evidence(known));
  expect(absent).toMatchObject({
    coverage: "unknown",
    changes: [{ state: "unknown" }],
  });
  expect(await compare(evidence(known), evidence())).toMatchObject({
    coverage: "unknown",
  });
  const partial: WasmInterface = {
    state: "partial",
    issues: ["unread import table"],
    entries: [],
  };
  expect(await compare(evidence(partial), evidence(known))).toMatchObject({
    coverage: "partial",
    changes: [{ state: "unknown" }],
  });
  expect(await compare(evidence(), evidence(partial))).toMatchObject({
    coverage: "unknown",
  });
  const unsupported = facts("f");
  unsupported.entries[0]!.signature = null;
  expect(await compare(evidence(known), evidence(unsupported))).toMatchObject({
    changes: [{ state: "unknown" }],
  });
  const partialMatch = facts("f");
  partialMatch.state = "partial";
  partialMatch.issues = ["Later imports were not examined"];
  expect(await compare(evidence(partialMatch), evidence(known))).toMatchObject({
    changes: [{ state: "unknown" }],
  });
  expect(await compare(evidence(), evidence())).toMatchObject({
    coverage: "unknown",
    changes: [],
  });
});

it("authenticates semantic Evidence and rejects altered artifact digests", async () => {
  const left = JSON.parse(JSON.stringify(evidence(facts("f"))));
  left.normalized_result.interface.entries[0].name = "tampered";
  const rebound = JSON.parse(JSON.stringify(evidence(facts("f"))));
  rebound.subject.identity.sha256 = "b".repeat(64);
  for (const rejected of [left, rebound])
    expect(
      await compareWasmInterfaces({
        left: rejected,
        right: evidence(facts("f")),
        scope: "both",
      }),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "EvidenceIntegrityError",
        side: "left",
        diagnostics: { input_path: ["left"] },
      },
    });
});

it("refuses a non-Evidence side with the shared bounded integrity failure", async () => {
  const result = await compareWasmInterfaces({
    left: {},
    right: evidence(facts("f")),
    scope: "both",
  });
  if (result.ok) throw new Error("an empty object was admitted as Evidence");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "evidence_integrity_mismatch",
  });
  expect(result.error.message.length).toBeLessThan(600);
});

it("refuses another producer's Evidence by its operation", async () => {
  const other = createEvidence(
    { path: "/artifacts/app.wasm", sha256: "a".repeat(64), format: "file" },
    { id: "fixture", name: "typed fixture", version: "1" },
    { operation: "inspect_binary", parameters: {}, result: {} },
  );
  expect(
    await compareWasmInterfaces({
      left: evidence(facts("f")),
      right: other,
      scope: "both",
    }),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [
        {
          path: ["right"],
          reason: "invalid_value",
          message:
            "Expected inspect_wasm_artifact Evidence, received inspect_binary",
        },
      ],
    },
  });
});

it("resolves the right side through the shared resolver once the left is admitted", async () => {
  const left = evidence(facts("f"));
  const missingId = `ev_${"e".repeat(64)}`;
  expect(
    await compareWasmInterfaces(
      {
        left,
        right: { kind: "retained-evidence", evidence_id: missingId },
        scope: "both",
      },
      {},
      () => undefined,
    ),
  ).toMatchObject({
    ok: false,
    error: {
      evidenceId: missingId,
      reason: "missing",
      diagnostics: { input_path: ["right"] },
    },
  });
});

it("reads the retained parent of a supplied inspection summary", async () => {
  const left = evidence(facts("f"));
  const right = evidence(facts("f", "i64"));
  const summary = createEvidence(
    { kind: "unknown", reason: "derived-from-linked-evidence" },
    { id: "fixture", name: "typed fixture", version: "1" },
    {
      operation: "inspect_analysis_view",
      parameters: {},
      result: {
        kind: "summary",
        parent_operation: "inspect_wasm_artifact",
        parent_evidence_id: right.evidence_id,
      },
    },
  );
  const lookup = (id: string) =>
    id === left.evidence_id
      ? left
      : id === right.evidence_id
        ? right
        : undefined;
  const result = await compareWasmInterfaces(
    {
      left: { kind: "retained-evidence", evidence_id: left.evidence_id },
      right: summary,
      scope: "both",
    },
    {},
    lookup,
  );
  if (!result.ok) throw result.error;
  expect(result.value.sources.map(({ evidence_id }) => evidence_id)).toEqual([
    left.evidence_id,
    right.evidence_id,
  ]);
  expect(
    await compareWasmInterfaces(
      { left: summary, right: summary, scope: "both" },
      {},
      () => undefined,
    ),
  ).toMatchObject({
    ok: false,
    error: {
      evidenceId: right.evidence_id,
      reason: "missing",
      diagnostics: { input_path: ["left"] },
    },
  });
});

it("requires the producer's file subject format even for authentic Evidence", async () => {
  const wrongFormat = evidence(facts("f"), "pe");
  expect(parseEvidence(wrongFormat)).toEqual(wrongFormat);
  expect(
    await compareWasmInterfaces({
      left: wrongFormat,
      right: evidence(facts("f")),
      scope: "both",
    }),
  ).toMatchObject({
    ok: false,
    error: { _tag: "EvidenceIntegrityError", side: "left" },
  });
});

it.each(["left", "right"] as const)(
  "names the %s argument whose Evidence is rejected",
  async (side) => {
    const tampered = JSON.parse(JSON.stringify(evidence(facts("f"))));
    tampered.normalized_result.interface.entries[0].name = "tampered";
    const report = wasmArtifactFixture();
    const otherSelection = createEvidence(
      {
        path: report.artifact.path,
        sha256: report.artifact.sha256,
        format: "file",
      },
      { id: "fixture", name: "typed fixture", version: "1" },
      {
        operation: "inspect_wasm_artifact",
        parameters: { path: "/artifacts/other.wasm" },
        result: report,
        confidence: "observed",
      },
    );
    for (const rejected of [tampered, otherSelection])
      expect(
        await compareWasmInterfaces({
          left: side === "left" ? rejected : evidence(facts("f")),
          right: side === "right" ? rejected : evidence(facts("f")),
          scope: "both",
        }),
      ).toMatchObject({
        ok: false,
        error: { _tag: "EvidenceIntegrityError", side },
      });
  },
);

it("resolves exact retained references and permits cancellation between comparison batches", async () => {
  const left = evidence(facts("f"));
  const right = evidence(facts("f", "i64"));
  const references = {
    left: { kind: "retained-evidence", evidence_id: left.evidence_id },
    right: { kind: "retained-evidence", evidence_id: right.evidence_id },
    scope: "both",
  };
  expect(await compareWasmInterfaces(references)).toMatchObject({
    ok: false,
    error: { _tag: "EvidenceIntegrityError" },
  });
  const result = await compareWasmInterfaces(references, {}, (id) =>
    id === left.evidence_id ? left : right,
  );
  if (!result.ok) throw result.error;
  expect(result.value.evidence.evidence_links).toEqual([
    left.evidence_id,
    right.evidence_id,
  ]);
  const large = facts("f");
  large.entries.push(
    ...Array.from({ length: 2000 }, (_, i) => facts(`f${i}`).entries[0]!),
  );
  const controller = new AbortController();
  const reason = { request: "cancel between interface batches" };
  const pending = compareWasmInterfaces(
    { left: evidence(large), right: evidence(large), scope: "both" },
    { signal: controller.signal },
  );
  setImmediate(() => controller.abort(reason));
  const cancelled = await pending;
  if (cancelled.ok) throw new Error("Expected cancellation between batches");
  expect(cancelled.error).toMatchObject({ _tag: "AnalysisCancelledError" });
  expect(cancelled.error.cause).toBe(reason);
  expect(cancelled.error.partialObservation).toBeUndefined();
});

it("admits each selected inventory independently and recovers a combined comparison with more capacity", async () => {
  const left = evidence(facts("left"));
  const right = evidence(facts("right"));
  const empty = evidence({ state: "complete", issues: [], entries: [] });
  const alone = await compareWasmInterfaces({
    left,
    right: empty,
    scope: "both",
    max_interface_bytes: 2048,
  });
  expect(alone.ok).toBe(true);
  const selected = { left, right, scope: "both" as const };
  const combined = await compareWasmInterfaces({
    ...selected,
    max_interface_bytes: 2048,
  });
  if (combined.ok)
    throw new Error("Expected combined comparison capacity refusal");
  const projected = projectAnalysisError(combined.error);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: {
      reported_limits: { maximum_bytes: 2048, source: "request" },
      limit: {
        control_kind: "parameter",
        parameter: "max_interface_bytes",
        effective_value: 2048,
        unit: "bytes",
        minimum: 1,
        maximum: bufferConstants.MAX_STRING_LENGTH,
        default_value: 33_554_432,
        applies_at: "next_call",
      },
      refusal: {
        kind: "adjustable_budget",
        operation: "compare_wasm_interfaces",
        control: "max_interface_bytes",
        effective_value: 2048,
        unit: "bytes",
        range: { minimum: 1, maximum: bufferConstants.MAX_STRING_LENGTH },
        default_value: 33_554_432,
      },
    },
  });
  expect(projected.details?.limit).not.toHaveProperty("required_value");
  expect(projected.remediation.action).toContain("max_interface_bytes");
  const recovered = await compareWasmInterfaces({
    ...selected,
    max_interface_bytes: 8192,
  });
  if (!recovered.ok) throw recovered.error;
  expect(recovered.value.evidence.normalized_result).toMatchObject({
    coverage: "complete-within-inputs",
    summary: { added: 1, removed: 1 },
  });
  expect(recovered.value.evidence.parameters).toMatchObject({
    max_interface_bytes: 8192,
  });
});

it.each([false, true])(
  "keeps a one-sided unsupported interface unknown with reverse=%s",
  async (reverse) => {
    const empty: WasmInterface = { state: "complete", issues: [], entries: [] };
    const unsupported = facts("exception");
    unsupported.entries[0]!.signature = null;
    unsupported.entries[0]!.issue = "Unsupported exnref global type";
    const sides = reverse ? [unsupported, empty] : [empty, unsupported];
    expect(await compare(evidence(sides[0]), evidence(sides[1]))).toMatchObject(
      {
        coverage: "partial",
        summary: { added: 0, removed: 0, unknown: 1 },
        changes: [{ state: "unknown" }],
      },
    );
  },
);

it("preserves the caller reason when comparison admission is already cancelled", async () => {
  const left = evidence(facts("f"));
  const right = evidence(facts("f"));
  const reason = { request: "cancel before comparison" };
  const preAborted = await compareWasmInterfaces(
    { left, right, scope: "both" },
    { signal: AbortSignal.abort(reason) },
  );
  if (preAborted.ok) throw new Error("Expected cancellation before comparison");
  expect(preAborted.error.cause).toBe(reason);
});

it.each([false, true])(
  "recovers the complete comparison when cancelled at the final handoff (source refusal=%s)",
  async (refuseSource) => {
    const left = evidence(facts("changed"));
    const right = evidence(facts("changed", "i64"));
    const reason = { request: "cancel completed comparison" };
    const controller = new AbortController();
    const pending = compareWasmInterfaces(
      { left, right, scope: "both" },
      { signal: controller.signal },
    );
    await nextTurn();
    controller.abort(reason);
    const result = await pending;
    if (result.ok)
      throw new Error("Expected cancellation during final handoff");
    expect(result.error).toMatchObject({ _tag: "AnalysisCancelledError" });
    expect(result.error.cause).toBe(reason);
    expect(result.sourceEvidence).toEqual([left, right]);
    const retainedSources: string[] = [];
    const refused = new EvidenceIntegrityError(
      "WASM inventory recording refused",
    );
    const retained = retainAnalysisResultSources(
      "compare_wasm_interfaces",
      (source) => {
        retainedSources.push(source.evidence_id);
        return refuseSource && source.evidence_id === right.evidence_id
          ? err(refused)
          : ok("added");
      },
      result,
      { evidenceForAnalysis: () => undefined },
    );
    if (retained.ok) throw new Error("Expected cancellation");
    expect(retained.error).toBe(result.error);
    expect(retainedSources).toEqual([left.evidence_id, right.evidence_id]);
    const completion = retained.error.sourcePublicationRecovery?.completed;
    if (refuseSource) {
      expect(retained.error.secondaryFailures).toEqual([refused]);
      expect(retained.error.partialObservation).toBeUndefined();
      expect(completion).toMatchObject({
        kind: "unretained-evidence",
        source_closure: "not-established",
      });
    }
    const partial = parseEvidence(
      completion?.kind === "unretained-evidence"
        ? completion.evidence
        : retained.error.partialObservation,
    );
    expect(partial).toMatchObject({
      operation: "compare_wasm_interfaces",
      confidence: "derived",
      authority: "analyst-inference",
      evidence_links: [left.evidence_id, right.evidence_id],
    });
    expect(
      wasmInterfaceComparisonSchema.parse(partial.normalized_result),
    ).toMatchObject({
      coverage: "complete-within-inputs",
      summary: { changed: 1, added: 0, removed: 0, unchanged: 0, unknown: 0 },
    });
  },
);

it("does not report unexpected output-construction failures as invalid caller Evidence", async () => {
  const failure = new Error("comparison output construction failed");
  const parse = vi
    .spyOn(wasmInterfaceComparisonSchema, "parse")
    .mockImplementation(() => {
      throw failure;
    });
  try {
    await expect(
      compareWasmInterfaces({
        left: evidence(facts("f")),
        right: evidence(facts("f")),
        scope: "both",
      }),
    ).rejects.toBe(failure);
  } finally {
    parse.mockRestore();
  }
});
