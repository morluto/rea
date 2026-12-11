import type { AnalysisError } from "../analysisErrorBase.js";
import { z } from "zod";
import { evidenceTargetIdentity } from "../evidence.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { jsonValueSchema, type JsonValue } from "../jsonValue.js";
import { analysisInputErrorFromIssues } from "../inputIssueProjection.js";
import { err, ok, type Result } from "../result.js";
import {
  nativeAddressListSchema,
  nativeObservationSourceSchemas,
  type NativeObservation,
} from "../native/nativeObservation.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  PLACEHOLDER_COVERAGE,
  selectViewPageWithSingleRowFallback,
} from "./byteBoundedViewRows.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  analysisViewInputError,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import {
  pageViewCoverage,
  unavailableViewCoverage,
} from "./analysisViewCoverage.js";
import {
  nativeContextViewRequestSchema,
  nativeObservationViewRequestSchema,
  nativeSourceContextSchema,
  type NativeSourceContext,
} from "./nativeObservationSchemas.js";
import { projectNativeGraphRows } from "./nativeGraphView.js";

/** What an address page leaves in the complete parent, when recorded. */
const XREFS_ADDRESS_PAGE_LIMITATION =
  "This page contains source addresses only, not reference kinds or provenance. Retrieve or export the complete parent Evidence for any additional provider details it recorded.";

const readAddresses = createAnalysisViewResultReader(nativeAddressListSchema);
const readAddress = createAnalysisViewResultReader(
  nativeObservationSourceSchemas.procedure_address,
);
const readResolution = createAnalysisViewResultReader(
  nativeObservationSourceSchemas.resolve_containing_procedure,
);
const readGraph = createAnalysisViewResultReader(
  nativeObservationSourceSchemas.get_call_graph,
);
const observationResult = <
  Operation extends NativeObservation["operation"],
  Value,
>(
  operation: Operation,
  read: Result<Value, AnalysisError>,
) => (read.ok ? ok({ operation, result: read.value }) : read);

const readSource = (
  parent: AnalysisViewParent,
): Result<NativeObservation, AnalysisError> => {
  switch (parent.operation) {
    case "procedure_callees":
    case "procedure_callers":
    case "xrefs":
      return observationResult(parent.operation, readAddresses(parent));
    case "procedure_address":
      return observationResult(parent.operation, readAddress(parent));
    case "resolve_containing_procedure":
      return observationResult(parent.operation, readResolution(parent));
    case "get_call_graph":
      return observationResult(parent.operation, readGraph(parent));
    default:
      return err(
        analysisViewInputError([
          {
            path: ["source"],
            reason: "invalid_value",
            message:
              "This parent does not record a supported native observation.",
          },
        ]),
      );
  }
};
const readContext = (
  parent: AnalysisViewParent,
  source: NativeObservation,
): Result<NativeSourceContext, AnalysisError> => {
  const values = {
    subject: parent.subject,
    provider: parent.provider,
    analysis_profile: parent.analysisProfile,
    authority: parent.authority,
    environment: parent.environment,
    limitations: parent.limitations,
    result_limitations:
      source.operation === "get_call_graph" ? source.result.limitations : null,
  };
  const parsed = nativeSourceContextSchema.safeParse(values);
  return parsed.success
    ? ok(parsed.data)
    : err(
        analysisInputErrorFromIssues(
          "inspect_analysis_view",
          parsed.error.issues.map((issue) => ({
            ...issue,
            path: ["source", ...issue.path],
          })),
          { source: values },
          { cause: parsed.error },
        ),
      );
};
const recordRow = <Value>(record: Value, source_index: number) => ({
  source_index,
  record,
});
const textRow = (text: string, source_index: number) => ({
  source_index,
  text,
});

const addressRow = (address: string, source_index: number) => ({
  source_index,
  address,
});

const observationRows = (
  source: NativeObservation,
  view: { readonly offset: number; readonly limit: number },
  baseEnvelope: Readonly<Record<string, unknown>>,
) => {
  switch (source.operation) {
    case "procedure_address":
    case "procedure_callees":
    case "procedure_callers":
    case "xrefs": {
      const addresses =
        source.operation === "procedure_address"
          ? [source.result]
          : source.result;
      const page = selectViewPageWithSingleRowFallback(
        addresses,
        view,
        { matches: undefined, project: addressRow },
        baseEnvelope as { readonly parent_evidence_id: string },
        `native observation ${source.operation}`,
        {
          envelope: {
            ...baseEnvelope,
            items: { type: "addresses" as const, rows: [] },
          } as unknown as JsonValue,
        },
      );
      return {
        parent_operation: source.operation,
        total: page.coverage.total,
        items: { type: "addresses" as const, rows: page.items },
      };
    }
    case "resolve_containing_procedure": {
      const page = selectViewPageWithSingleRowFallback(
        [source.result],
        view,
        { matches: undefined, project: recordRow },
        baseEnvelope as { readonly parent_evidence_id: string },
        "native observation resolve_containing_procedure",
        {
          envelope: {
            ...baseEnvelope,
            items: { type: "resolutions" as const, rows: [] },
          } as unknown as JsonValue,
        },
      );
      return {
        parent_operation: source.operation,
        total: page.coverage.total,
        items: { type: "resolutions" as const, rows: page.items },
      };
    }
    case "get_call_graph":
      return {
        parent_operation: source.operation,
        ...projectNativeGraphRows(source.result, view, {
          ...baseEnvelope,
          items: { type: "graph-nodes" as const, messages: [], rows: [] },
        } as unknown as JsonValue),
      };
  }
};
const contextRows = (
  source: NativeSourceContext,
  view: z.output<typeof nativeContextViewRequestSchema>,
  shared: Readonly<Record<string, unknown>> & {
    readonly parent_evidence_id: string;
  },
) => {
  const page = <Facet extends typeof view.facet, Value, Row>(
    facet: Facet,
    values: readonly Value[],
    project: (value: Value, sourceIndex: number) => Row,
  ) => {
    const viewWithFacet = { ...view, facet };
    const { items: rows, coverage } = selectViewPageWithSingleRowFallback(
      values,
      view,
      { matches: undefined, project },
      shared,
      `native context ${facet}`,
      {
        envelope: {
          ...shared,
          facet,
          view: viewWithFacet,
          items: { type: facet, rows: [] },
          coverage: PLACEHOLDER_COVERAGE,
        } as unknown as JsonValue,
      },
    );
    return {
      facet,
      view: viewWithFacet,
      items: { type: facet, rows },
      coverage,
    };
  };
  switch (view.facet) {
    case "overview": {
      const {
        analysis_profile,
        limitations: _limitations,
        result_limitations: _result,
        ...overview
      } = source;
      return page(
        view.facet,
        [
          {
            ...overview,
            analysis_profile_digest: analysis_profile?.digest ?? null,
          },
        ],
        recordRow,
      );
    }
    case "analysis-profile":
      return page(view.facet, [source.analysis_profile], recordRow);
    case "limitations":
      return page(view.facet, source.limitations, textRow);
    case "result-limitations": {
      const { result_limitations: limitations } = source;
      return limitations === null
        ? {
            facet: view.facet,
            view: { ...view, facet: view.facet },
            items: { type: view.facet, rows: null },
            coverage: null,
          }
        : page(view.facet, limitations, textRow);
    }
  }
};

/** Select recorded native facts without repeating provider profiles or complete caveat inventories. */
export const projectNativeObservationView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    | SummaryAnalysisView
    | z.output<typeof nativeObservationViewRequestSchema>
    | z.output<typeof nativeContextViewRequestSchema>
  >(admitted, "summary", "native-observation", "native-context");
  if (view === undefined)
    return invalidAnalysisView(
      "Use summary, native-observation or native-context with this source.",
    );
  const source = readSource(parent);
  if (!source.ok) return source;
  const context = readContext(parent, source.value);
  if (!context.ok) return context;
  const sourceContext = {
    materialization: "reference" as const,
    digest: digestCanonicalValue(
      {
        ...context.value,
        subject: evidenceTargetIdentity(context.value),
      },
      "Native source context",
    ),
    evidence_limitation_count: context.value.limitations.length,
    result_limitation_count: context.value.result_limitations?.length ?? null,
  };
  const common = {
    parent_evidence_id: parent.evidenceId,
    parent_digest: parent.evidenceId.slice(3),
    artifact: parent.artifact ?? null,
    source_provider: context.value.provider,
    source_analysis_profile_digest:
      context.value.analysis_profile?.digest ?? null,
    source_parameters: jsonValueSchema.parse(parent.parameters ?? {}),
    source_context: sourceContext,
    limitations: ["Source caveats require native-context."],
    unknowns: [
      "Interpretation beyond recorded rows is unknown until source caveats are read.",
    ],
  };
  if (view.kind === "native-context") {
    const shared = {
      ...common,
      kind: "native-context" as const,
      parent_operation: source.value.operation,
    };
    const page = contextRows(context.value, view, shared);
    if (page.coverage === null)
      return ok({
        ...shared,
        ...page,
        coverage: unavailableViewCoverage(),
        unknowns: [
          "Result limitations are not applicable to this primitive observation; null does not report an examined empty list.",
        ],
      });
    return ok({ ...shared, ...page });
  }
  const selection = view.kind === "summary" ? { offset: 0, limit: 64 } : view;
  const observationPrefix = {
    ...common,
    ...(source.value.operation === "xrefs"
      ? { unknowns: [...common.unknowns, XREFS_ADDRESS_PAGE_LIMITATION] }
      : {}),
    parent_operation: source.value.operation,
  };
  const page = observationRows(source.value, selection, {
    ...observationPrefix,
    kind: view.kind,
    view,
    summary: { observations: Number.MAX_SAFE_INTEGER },
    coverage: PLACEHOLDER_COVERAGE,
  });
  const { total, ...payload } = page;
  const observation = {
    ...observationPrefix,
    ...payload,
    summary: { observations: total },
    coverage: pageViewCoverage(selection.offset, page.items.rows.length, total),
  };
  return view.kind === "summary"
    ? ok({ ...observation, kind: "summary" as const, view })
    : ok({ ...observation, kind: "native-observation" as const, view });
};
