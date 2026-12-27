import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import {
  browserCaptureComparisonInputSchema,
  browserCaptureComparisonRequestSchema,
  type BrowserCaptureComparisonInput,
  type BrowserCaptureComparisonRequest,
} from "../domain/browserCaptureComparison.js";
import type { z } from "zod";
import type { retainedEvidenceReferenceSchema } from "../domain/evidenceReference.js";
import { isRecord } from "../kernel/isRecord.js";
import { err, ok, type Result } from "../domain/result.js";
import { parseAnalysisInput } from "./AnalysisInput.js";
import {
  resolveEvidenceInput,
  type EvidenceLookup,
} from "./EvidenceInputResolver.js";

const OPERATION = "compare_web_captures";

type Producer =
  | "inspect_web_page"
  | "discover_webmcp_tools"
  | "capture_browser_scenario";

export interface ResolvedBrowserCaptureComparison {
  readonly input: BrowserCaptureComparisonInput;
  readonly sources: readonly string[];
}

type RetainedEvidenceReference = z.output<
  typeof retainedEvidenceReferenceSchema
>;

const isReference = (value: unknown): value is RetainedEvidenceReference =>
  isRecord(value) && value.kind === "retained-evidence";

const completeRecordId = (
  record: { readonly operation: string; readonly normalized_result: unknown },
  producer: Producer,
): string | undefined => {
  if (record.operation !== "inspect_analysis_view") return undefined;
  const summary = record.normalized_result;
  return isRecord(summary) &&
    summary.kind === "summary" &&
    summary.parent_operation === producer &&
    typeof summary.parent_evidence_id === "string"
    ? summary.parent_evidence_id
    : undefined;
};

const namesRetainedCapture = (raw: unknown): boolean => {
  if (!isRecord(raw)) return false;
  const side = (value: unknown) =>
    isRecord(value) &&
    (isReference(value.inspection) || isReference(value.webmcp));
  return (
    isReference(raw.before_scenario) ||
    isReference(raw.after_scenario) ||
    side(raw.before) ||
    side(raw.after)
  );
};

export const admitBrowserCaptureComparison = (
  raw: unknown,
  lookup: EvidenceLookup | undefined,
): Result<ResolvedBrowserCaptureComparison, AnalysisError> => {
  if (!namesRetainedCapture(raw)) {
    const input = parseAnalysisInput(
      OPERATION,
      raw,
      browserCaptureComparisonInputSchema,
    );
    return input.ok ? ok({ input: input.value, sources: [] }) : input;
  }
  const parsed = parseAnalysisInput(
    OPERATION,
    raw,
    browserCaptureComparisonRequestSchema,
  );
  if (!parsed.ok) return parsed;
  return resolveBrowserCaptureComparison(parsed.value, lookup);
};

const isInlineOnly = (
  request: BrowserCaptureComparisonRequest,
): request is BrowserCaptureComparisonInput => !namesRetainedCapture(request);

export const resolveBrowserCaptureComparison = (
  request: BrowserCaptureComparisonRequest,
  lookup: EvidenceLookup | undefined,
): Result<ResolvedBrowserCaptureComparison, AnalysisError> => {
  if (isInlineOnly(request)) return ok({ input: request, sources: [] });
  const sources: string[] = [];
  const resolve = (
    value: unknown,
    path: readonly string[],
    producer: Producer,
  ): Result<unknown, AnalysisError> => {
    if (!isReference(value)) return ok(value);
    const selected = resolveEvidenceInput(value, lookup);
    if (!selected.ok) return selected;
    const parentId = completeRecordId(selected.value, producer);
    const complete =
      parentId === undefined
        ? selected
        : resolveEvidenceInput(
            { kind: "retained-evidence", evidence_id: parentId },
            lookup,
          );
    if (!complete.ok) return complete;
    if (complete.value.operation !== producer)
      return err(
        new AnalysisInputError(OPERATION, undefined, [
          {
            path: [...path],
            reason: "invalid_value",
            message: `Select retained ${producer} Evidence or its inspect_analysis_view summary; ${value.evidence_id} is ${selected.value.operation} Evidence.`,
          },
        ]),
      );
    sources.push(complete.value.evidence_id);
    return ok(complete.value.normalized_result);
  };
  let assembled: Record<string, unknown>;
  if ("before_scenario" in request) {
    const before = resolve(
      request.before_scenario,
      ["before_scenario"],
      "capture_browser_scenario",
    );
    if (!before.ok) return before;
    const after = resolve(
      request.after_scenario,
      ["after_scenario"],
      "capture_browser_scenario",
    );
    if (!after.ok) return after;
    assembled = {
      ...request,
      before_scenario: before.value,
      after_scenario: after.value,
    };
  } else {
    const side = (
      name: "before" | "after",
    ): Result<Record<string, unknown>, AnalysisError> => {
      const inspection = resolve(
        request[name].inspection,
        [name, "inspection"],
        "inspect_web_page",
      );
      if (!inspection.ok) return inspection;
      const webmcp = resolve(
        request[name].webmcp,
        [name, "webmcp"],
        "discover_webmcp_tools",
      );
      if (!webmcp.ok) return webmcp;
      return ok({ inspection: inspection.value, webmcp: webmcp.value });
    };
    const before = side("before");
    if (!before.ok) return before;
    const after = side("after");
    if (!after.ok) return after;
    assembled = { ...request, before: before.value, after: after.value };
  }
  const input = parseAnalysisInput(
    OPERATION,
    assembled,
    browserCaptureComparisonInputSchema,
  );
  return input.ok ? ok({ input: input.value, sources }) : input;
};
