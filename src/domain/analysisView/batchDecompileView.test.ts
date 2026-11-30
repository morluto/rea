import { describe, expect, it } from "vitest";
import type { AnalysisErrorProjection } from "../analysisErrorProjection.js";
import { createEvidence } from "../evidence.js";
import { unknownTarget } from "../targetIdentity.js";
import { projectAnalysisView } from "./analysisView.js";
import { analysisViewResultSchema } from "./analysisViewResult.js";
import {
  batchDecompileViewRequestSchema,
  smallerBatchDecompileSelection,
} from "./batchDecompileView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { BatchDecompileItem } from "../native/batchDecompile.js";

const ghidraDiagnostics = (
  extra: Record<string, string> = {},
): Record<string, string> => ({
  diagnostic_scope: "request",
  target_path: "/fixtures/program",
  target_sha256: "a".repeat(64),
  runtime_root: "/tmp/ghidra-runtime",
  socket_root: "/tmp/ghidra-sockets",
  endpoint_path: "/tmp/ghidra-sockets/bridge.sock",
  project_root: "/tmp/ghidra-runtime/project",
  ghidra_log_path: "/tmp/ghidra-runtime/ghidra.log",
  script_log_path: "/tmp/ghidra-runtime/script.log",
  ...extra,
});

const ambiguousError = (
  operation: string | undefined,
  options: {
    readonly selector?: string;
    readonly candidates?: readonly string[];
    readonly diagnostics?: Record<string, string>;
    readonly providerId?: string;
    readonly code?: AnalysisErrorProjection["code"];
    readonly category?: AnalysisErrorProjection["category"];
    readonly message?: string;
    readonly reason?: string;
    readonly recovery?: AnalysisErrorProjection["recovery"];
    readonly refusalOperation?: string;
  } = {},
): AnalysisErrorProjection => {
  const selector = options.selector ?? "dup";
  const candidates = options.candidates ?? ["0x401000", "0x402000"];
  const message =
    options.message ?? `Ghidra procedure name is ambiguous: ${selector}`;
  const refusalOperation = options.refusalOperation ?? operation;
  return {
    code: options.code ?? "invalid_request",
    category: options.category ?? "invalid_input",
    message,
    retryable: false,
    remediation: {
      action:
        "Choose an explicit procedure entry address from the reported candidates. Use list_procedures or search_procedures to inspect the current Ghidra inventory.",
    },
    ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
    details: {
      ...(operation === undefined ? {} : { operation }),
      ...(options.providerId === undefined
        ? {}
        : { provider_id: options.providerId }),
      ...(options.reason === undefined ? {} : { reason: options.reason }),
      issues: [
        {
          path: ["procedure"],
          reason: "invalid_value",
          message,
          observed: { procedure: selector },
        },
      ],
      refusal: {
        kind: "ambiguous_selector",
        ...(refusalOperation === undefined
          ? {}
          : { operation: refusalOperation }),
        field: ["procedure"],
        candidates: [...candidates],
      },
      related_operations: ["list_procedures", "search_procedures"],
      ...(options.diagnostics === undefined
        ? {}
        : { diagnostics: options.diagnostics }),
    },
  };
};

const batchParent = (items: readonly BatchDecompileItem[]) => {
  const succeeded = items.filter(({ status }) => status === "ok").length;
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    { id: "workflow", name: "Workflow", version: "1" },
    {
      operation: "batch_decompile",
      parameters: { addresses: items.map(({ address }) => address) },
      result: {
        items,
        total: items.length,
        succeeded,
        failed: items.length - succeeded,
      },
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  const parent: AnalysisViewParent = {
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    predicateType: evidence.predicate_type,
    provider: evidence.provider,
    limitations: evidence.limitations,
    normalizedResult: evidence.normalized_result,
  };
  return { evidence, parent };
};

const projectItems = (
  parent: AnalysisViewParent,
  view: Partial<
    Parameters<typeof batchDecompileViewRequestSchema.parse>[0]
  > = {},
) => {
  const admitted = batchDecompileViewRequestSchema.parse({
    kind: "batch-decompile",
    collection: "items",
    ...view,
  });
  const projected = projectAnalysisView(parent, admitted);
  if (!projected.ok) throw projected.error;
  expect(analysisViewResultSchema.safeParse(projected.value).success).toBe(
    true,
  );
  return projected.value;
};

describe("batchDecompileView compact error diagnostics", () => {
  it("compacts structurally matching lookup and decompile errors while preserving provenance, recovery, and parent fidelity", () => {
    const diagnostics = ghidraDiagnostics();
    const ghidraLookup = ambiguousError("procedure_address", { diagnostics });
    const ghidraDecompile = ambiguousError("procedure_pseudo_code", {
      diagnostics,
    });
    const kunaLookup = ambiguousError("procedure_address", {
      selector: "kuna_dup",
      providerId: "kuna",
    });
    const kunaDecompile = ambiguousError("procedure_pseudo_code", {
      selector: "kuna_dup",
      providerId: "kuna",
    });
    const { evidence, parent } = batchParent([
      {
        address: "dup",
        procedure: { status: "unknown", error: ghidraLookup },
        status: "error",
        error: ghidraDecompile,
        limitations: ["item-caveat"],
      },
      {
        address: "kuna_dup",
        procedure: { status: "unknown", error: kunaLookup },
        status: "error",
        error: kunaDecompile,
      },
    ]);
    const parentSnapshot = structuredClone(evidence);

    const complete = projectItems(parent);
    const explicitComplete = projectItems(parent, {
      error_detail: "complete",
    });
    const compact = projectItems(parent, { error_detail: "compact" });

    if (
      complete.kind !== "batch-decompile" ||
      !("items" in complete) ||
      explicitComplete.kind !== "batch-decompile" ||
      !("items" in explicitComplete) ||
      compact.kind !== "batch-decompile" ||
      !("items" in compact)
    )
      throw new Error("Expected batch-decompile items view");

    expect(complete.items).toEqual([
      {
        index: 0,
        address: "dup",
        procedure: { status: "unknown", error: ghidraLookup },
        status: "error",
        error: ghidraDecompile,
        limitations: ["item-caveat"],
      },
      {
        index: 1,
        address: "kuna_dup",
        procedure: { status: "unknown", error: kunaLookup },
        status: "error",
        error: kunaDecompile,
      },
    ]);
    expect(explicitComplete.items).toEqual(complete.items);

    expect(compact.items).toEqual([
      {
        index: 0,
        address: "dup",
        procedure: {
          status: "unknown",
          error: {
            projection: "matches-item-error-except-operation",
            code: "invalid_request",
            category: "invalid_input",
            operation: "procedure_address",
            complete_error_in_parent: true,
          },
        },
        status: "error",
        error: {
          projection: "compact",
          code: "invalid_request",
          category: "invalid_input",
          message: ghidraDecompile.message,
          retryable: false,
          remediation: ghidraDecompile.remediation,
          details: {
            operation: "procedure_pseudo_code",
            issues: ghidraDecompile.details?.issues,
            refusal: ghidraDecompile.details?.refusal,
            related_operations: ghidraDecompile.details?.related_operations,
          },
          omitted_detail_keys: ["diagnostics"],
          complete_error_in_parent: true,
        },
        limitations: ["item-caveat"],
      },
      {
        index: 1,
        address: "kuna_dup",
        procedure: {
          status: "unknown",
          error: {
            projection: "matches-item-error-except-operation",
            code: "invalid_request",
            category: "invalid_input",
            operation: "procedure_address",
            provider_id: "kuna",
            complete_error_in_parent: true,
          },
        },
        status: "error",
        error: {
          projection: "compact",
          code: "invalid_request",
          category: "invalid_input",
          message: kunaDecompile.message,
          retryable: false,
          remediation: kunaDecompile.remediation,
          details: kunaDecompile.details,
        },
      },
    ]);
    expect(Buffer.byteLength(JSON.stringify(compact.items))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(complete.items)),
    );
    expect(compact.unknowns).toContainEqual(
      expect.stringContaining("two independent provider calls"),
    );
    expect(complete.unknowns).not.toContainEqual(
      expect.stringContaining("Compact error projections"),
    );
    expect(evidence).toEqual(parentSnapshot);
  });

  it("keeps lookup failures independent on successful, unavailable, distinct, and duplicate-selector items", () => {
    const sharedMessage = "Procedure resolution failed for target";
    const { parent } = batchParent([
      // 0: Lookup failed, decompile succeeded
      {
        address: "fallback_ok",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "fallback_ok",
            diagnostics: ghidraDiagnostics(),
          }),
        },
        status: "ok",
        pseudocode: "int fallback_ok(void) { return 1; }",
      },
      // 1: Lookup failed, decompile unavailable
      {
        address: "fallback_unavail",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "fallback_unavail",
            diagnostics: ghidraDiagnostics(),
          }),
        },
        status: "unavailable",
        reason: "no_pseudocode",
      },
      // 2: Same message text, different refusal candidates (must NOT equate!)
      {
        address: "diff_candidates",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "diff_candidates",
            message: sharedMessage,
            candidates: ["0x1000", "0x2000"],
          }),
        },
        status: "error",
        error: ambiguousError("procedure_pseudo_code", {
          selector: "diff_candidates",
          message: sharedMessage,
          candidates: ["0x1000", "0x3000"],
        }),
      },
      // 3: Same message and actionable fields, different raw diagnostics (must NOT equate!)
      {
        address: "diff_diagnostics",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "diff_diagnostics",
            message: sharedMessage,
            diagnostics: ghidraDiagnostics({ failure_output: "lookup-stderr" }),
          }),
        },
        status: "error",
        error: ambiguousError("procedure_pseudo_code", {
          selector: "diff_diagnostics",
          message: sharedMessage,
          diagnostics: ghidraDiagnostics({
            failure_output: "decompile-stderr",
          }),
        }),
      },
      // 4: Same message, different recovery.operation (must NOT equate!)
      {
        address: "diff_recovery",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "diff_recovery",
            message: sharedMessage,
            recovery: {
              kind: "inspect_input_contract",
              operation: "procedure_address",
            },
          }),
        },
        status: "error",
        error: ambiguousError("procedure_pseudo_code", {
          selector: "diff_recovery",
          message: sharedMessage,
          recovery: {
            kind: "inspect_input_contract",
            operation: "procedure_pseudo_code",
          },
        }),
      },
      // 5: One has details.operation, one omits it (fail closed: must NOT equate!)
      {
        address: "missing_op",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "missing_op",
          }),
        },
        status: "error",
        error: ambiguousError(undefined, { selector: "missing_op" }),
      },
      // 6: details.refusal.operation differs from details.operation (fail closed!)
      {
        address: "mismatched_refusal_op",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "mismatched_refusal_op",
            refusalOperation: "other_operation",
          }),
        },
        status: "error",
        error: ambiguousError("procedure_pseudo_code", {
          selector: "mismatched_refusal_op",
        }),
      },
      // 7: Both errors omit details.operation (e.g. Kuna data-entry refusal: must NOT equate!)
      {
        address: "both_missing_op",
        procedure: {
          status: "unknown",
          error: ambiguousError(undefined, { selector: "both_missing_op" }),
        },
        status: "error",
        error: ambiguousError(undefined, { selector: "both_missing_op" }),
      },
      // 8: Both errors share the same mismatched details.refusal.operation (must NOT equate!)
      {
        address: "both_mismatched_refusal_op",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "both_mismatched_refusal_op",
            refusalOperation: "other_operation",
          }),
        },
        status: "error",
        error: ambiguousError("procedure_pseudo_code", {
          selector: "both_mismatched_refusal_op",
          refusalOperation: "other_operation",
        }),
      },
      // 9 & 10: Repeated duplicate selectors with different per-item outcomes
      {
        address: "dup",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            diagnostics: ghidraDiagnostics(),
          }),
        },
        status: "error",
        error: ambiguousError("procedure_pseudo_code", {
          diagnostics: ghidraDiagnostics(),
        }),
      },
      {
        address: "dup",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            diagnostics: ghidraDiagnostics(),
          }),
        },
        status: "error",
        error: ambiguousError("procedure_pseudo_code", {
          code: "execution_failure",
          category: "execution_failure",
          diagnostics: ghidraDiagnostics(),
        }),
      },
      // 8: Resolved procedure with name_error carrying verbose diagnostics
      {
        address: "0x405000",
        procedure: {
          status: "resolved",
          address: "0x405000",
          name: null,
          name_error: ambiguousError("address_name", {
            selector: "0x405000",
            diagnostics: ghidraDiagnostics(),
          }),
        },
        status: "ok",
        pseudocode: "void f(void) {}",
      },
    ]);

    const compact = projectItems(parent, { error_detail: "compact" });
    if (compact.kind !== "batch-decompile" || !("items" in compact))
      throw new Error("Expected batch-decompile items view");

    expect(compact.items).toMatchObject([
      {
        index: 0,
        address: "fallback_ok",
        procedure: {
          status: "unknown",
          error: {
            projection: "compact",
            details: { operation: "procedure_address" },
            omitted_detail_keys: ["diagnostics"],
            complete_error_in_parent: true,
          },
        },
        status: "ok",
      },
      {
        index: 1,
        address: "fallback_unavail",
        procedure: {
          status: "unknown",
          error: {
            projection: "compact",
            details: { operation: "procedure_address" },
            omitted_detail_keys: ["diagnostics"],
          },
        },
        status: "unavailable",
        reason: "no_pseudocode",
      },
      {
        index: 2,
        address: "diff_candidates",
        procedure: { status: "unknown", error: { projection: "compact" } },
        status: "error",
        error: { projection: "compact" },
      },
      {
        index: 3,
        address: "diff_diagnostics",
        procedure: {
          status: "unknown",
          error: {
            projection: "compact",
            omitted_detail_keys: ["diagnostics"],
          },
        },
        status: "error",
        error: {
          projection: "compact",
          omitted_detail_keys: ["diagnostics"],
        },
      },
      {
        index: 4,
        address: "diff_recovery",
        procedure: { status: "unknown", error: { projection: "compact" } },
        status: "error",
        error: { projection: "compact" },
      },
      {
        index: 5,
        address: "missing_op",
        procedure: { status: "unknown", error: { projection: "compact" } },
        status: "error",
        error: { projection: "compact" },
      },
      {
        index: 6,
        address: "mismatched_refusal_op",
        procedure: { status: "unknown", error: { projection: "compact" } },
        status: "error",
        error: { projection: "compact" },
      },
      {
        index: 7,
        address: "both_missing_op",
        procedure: { status: "unknown", error: { projection: "compact" } },
        status: "error",
        error: { projection: "compact" },
      },
      {
        index: 8,
        address: "both_mismatched_refusal_op",
        procedure: { status: "unknown", error: { projection: "compact" } },
        status: "error",
        error: { projection: "compact" },
      },
      {
        index: 9,
        address: "dup",
        procedure: {
          status: "unknown",
          error: {
            projection: "matches-item-error-except-operation",
            operation: "procedure_address",
          },
        },
        status: "error",
        error: { projection: "compact" },
      },
      {
        index: 10,
        address: "dup",
        procedure: {
          status: "unknown",
          error: { projection: "compact", code: "invalid_request" },
        },
        status: "error",
        error: { projection: "compact", code: "execution_failure" },
      },
      {
        index: 11,
        address: "0x405000",
        procedure: {
          status: "resolved",
          address: "0x405000",
          name: null,
          name_error: {
            projection: "compact",
            details: { operation: "address_name" },
            omitted_detail_keys: ["diagnostics"],
            complete_error_in_parent: true,
          },
        },
        status: "ok",
      },
    ]);
  });

  it("rejects mismatched complete/compact pages and forbids matching references on non-error rows", () => {
    const diagnostics = ghidraDiagnostics();
    const { parent } = batchParent([
      {
        address: "dup",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", { diagnostics }),
        },
        status: "error",
        error: ambiguousError("procedure_pseudo_code", { diagnostics }),
      },
      {
        address: "fallback_ok",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", { diagnostics }),
        },
        status: "ok",
        pseudocode: "int ok(void) { return 0; }",
      },
    ]);
    const complete = projectItems(parent);
    const compact = projectItems(parent, { error_detail: "compact" });
    if (
      complete.kind !== "batch-decompile" ||
      !("items" in complete) ||
      compact.kind !== "batch-decompile" ||
      !("items" in compact)
    )
      throw new Error("Expected batch-decompile items view");

    expect(
      analysisViewResultSchema.safeParse({
        ...complete,
        items: compact.items,
      }).success,
    ).toBe(false);
    expect(
      analysisViewResultSchema.safeParse({
        ...compact,
        items: complete.items,
      }).success,
    ).toBe(false);

    const invalidOkRow = {
      ...compact.items[1],
      procedure: {
        status: "unknown",
        error: {
          projection: "matches-item-error-except-operation",
          code: "invalid_request",
          category: "invalid_input",
          operation: "procedure_address",
          complete_error_in_parent: true,
        },
      },
    };
    expect(
      analysisViewResultSchema.safeParse({
        ...compact,
        items: [compact.items[0], invalidOkRow],
      }).success,
    ).toBe(false);
  });

  it("offers compact error_detail when a single error-bearing row exceeds delivery limits", () => {
    const baseView = {
      kind: "batch-decompile" as const,
      collection: "items" as const,
      offset: 0,
      limit: 1,
      where: {},
      include_pseudocode: false,
    };
    // Multi-row page still halves limit first and preserves error_detail.
    expect(
      smallerBatchDecompileSelection({
        kind: "batch-decompile",
        view: { ...baseView, limit: 4, error_detail: "compact" },
        items: [
          { index: 0, status: "error", procedure: { status: "unknown" } },
          { index: 1, status: "error", procedure: { status: "unknown" } },
        ],
      }),
    ).toEqual({ ...baseView, limit: 1, error_detail: "compact" });

    // Single error row in complete mode steps down to compact diagnostics.
    expect(
      smallerBatchDecompileSelection({
        kind: "batch-decompile",
        view: baseView,
        items: [
          { index: 0, status: "error", procedure: { status: "unknown" } },
        ],
      }),
    ).toEqual({ ...baseView, error_detail: "compact" });

    // Single ok row with unknown procedure (no inline body) also steps down to compact.
    expect(
      smallerBatchDecompileSelection({
        kind: "batch-decompile",
        view: baseView,
        items: [{ index: 0, status: "ok", procedure: { status: "unknown" } }],
      }),
    ).toEqual({ ...baseView, error_detail: "compact" });

    // Single ok row with name_error also steps down to compact.
    expect(
      smallerBatchDecompileSelection({
        kind: "batch-decompile",
        view: baseView,
        items: [
          {
            index: 0,
            status: "ok",
            procedure: { status: "resolved", name_error: { code: "e" } },
          },
        ],
      }),
    ).toEqual({ ...baseView, error_detail: "compact" });

    // Already compact stops (no infinite loop).
    expect(
      smallerBatchDecompileSelection({
        kind: "batch-decompile",
        view: { ...baseView, error_detail: "compact" },
        items: [
          { index: 0, status: "error", procedure: { status: "unknown" } },
        ],
      }),
    ).toBeUndefined();

    // Switching from compact items with inline pseudocode preserves compact error_detail.
    expect(
      smallerBatchDecompileSelection({
        kind: "batch-decompile",
        view: {
          ...baseView,
          include_pseudocode: true,
          error_detail: "compact",
        },
        items: [{ index: 2, status: "ok", procedure: { status: "unknown" } }],
      }),
    ).toEqual({
      kind: "batch-decompile",
      collection: "pseudocode",
      index: 2,
      error_detail: "compact",
    });

    // Oversized pseudocode page with an error-bearing procedure compacts errors first.
    const pseudocodeView = {
      kind: "batch-decompile" as const,
      collection: "pseudocode" as const,
      index: 2,
      offset: 0,
      limit: 16_384,
    };
    expect(
      smallerBatchDecompileSelection({
        kind: "batch-decompile",
        view: pseudocodeView,
        item: { procedure: { status: "unknown" } },
      }),
    ).toEqual({ ...pseudocodeView, error_detail: "compact" });

    // Once compact (or error-free), pseudocode pages halve limit while preserving error_detail.
    expect(
      smallerBatchDecompileSelection({
        kind: "batch-decompile",
        view: { ...pseudocodeView, error_detail: "compact" },
        item: { procedure: { status: "unknown" } },
      }),
    ).toEqual({ ...pseudocodeView, limit: 8_192, error_detail: "compact" });
  });

  it("supports compact error_detail on pseudocode pages without restoring omitted diagnostics", () => {
    const diagnostics = ghidraDiagnostics();
    const { parent } = batchParent([
      {
        address: "fallback_ok",
        procedure: {
          status: "unknown",
          error: ambiguousError("procedure_address", {
            selector: "fallback_ok",
            diagnostics,
          }),
        },
        status: "ok",
        pseudocode: "int fallback_ok(void) { return 1; }",
      },
      {
        address: "0x405000",
        procedure: {
          status: "resolved",
          address: "0x405000",
          name: null,
          name_error: ambiguousError("address_name", {
            selector: "0x405000",
            diagnostics,
          }),
        },
        status: "ok",
        pseudocode: "void named(void) {}",
      },
    ]);
    const projectBody = (
      index: number,
      errorDetail?: "complete" | "compact",
    ) => {
      const admitted = batchDecompileViewRequestSchema.parse({
        kind: "batch-decompile",
        collection: "pseudocode",
        index,
        ...(errorDetail === undefined ? {} : { error_detail: errorDetail }),
      });
      const projected = projectAnalysisView(parent, admitted);
      if (!projected.ok) throw projected.error;
      expect(analysisViewResultSchema.safeParse(projected.value).success).toBe(
        true,
      );
      return projected.value;
    };

    const completeBody = projectBody(0);
    const compactBody = projectBody(0, "compact");
    const compactNameErrorBody = projectBody(1, "compact");
    if (
      completeBody.kind !== "batch-decompile" ||
      !("item" in completeBody) ||
      compactBody.kind !== "batch-decompile" ||
      !("item" in compactBody) ||
      compactNameErrorBody.kind !== "batch-decompile" ||
      !("item" in compactNameErrorBody)
    )
      throw new Error("Expected batch-decompile pseudocode view");

    expect(completeBody.item.procedure).toMatchObject({
      status: "unknown",
      error: { details: { diagnostics } },
    });
    expect(compactBody.item.procedure).toMatchObject({
      status: "unknown",
      error: {
        projection: "compact",
        details: { operation: "procedure_address" },
        omitted_detail_keys: ["diagnostics"],
        complete_error_in_parent: true,
      },
    });
    expect(JSON.stringify(compactBody.item)).not.toContain("runtime_root");
    expect(compactNameErrorBody.item.procedure).toMatchObject({
      status: "resolved",
      address: "0x405000",
      name: null,
      name_error: {
        projection: "compact",
        details: { operation: "address_name" },
        omitted_detail_keys: ["diagnostics"],
        complete_error_in_parent: true,
      },
    });

    // Strict schema forbids mixing complete and compact pseudocode items.
    expect(
      analysisViewResultSchema.safeParse({
        ...completeBody,
        item: compactBody.item,
      }).success,
    ).toBe(false);
    expect(
      analysisViewResultSchema.safeParse({
        ...compactBody,
        item: completeBody.item,
      }).success,
    ).toBe(false);
  });
});
