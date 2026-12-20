import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { graphqlContractSchema } from "../apiContract/graphqlContract.js";
import { projectGraphqlContractView } from "./graphqlContractView.js";
import { z } from "zod";
import {
  apiContractSchema,
  apiContractOperationSchema,
  apiContractPathReferenceSchema,
  apiContractRequestBodyReferenceSchema,
  apiContractDiagnosticSchema,
  API_CONTRACT_OPERATION,
  type ApiContract,
} from "../apiContract/apiContract.js";
import { apiContractViewRequestSchema } from "../apiContract/apiContractQuery.js";
import { AnalysisInputError } from "../analysisErrorCore.js";
import { err, ok } from "../result.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { boundedViewLimitations } from "./analysisViewCoverage.js";
import { matchingViewFields, pickFields } from "./selectViewRows.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import {
  INSPECT_ANALYSIS_VIEW_OPERATION,
  invalidAnalysisView,
} from "./analysisViewErrors.js";

export const apiContractViewContextSchema = apiContractSchema.omit({
  operations: true,
  path_item_references: true,
  request_body_references: true,
  diagnostics: true,
  limitations: true,
});
const requiredFields = {
  operations: {
    operation_id: true,
    operation_key: true,
    source_pointer: true,
    state: true,
    reason: true,
  },
  pathReferences: {
    reference_id: true,
    source_pointer: true,
    state: true,
    credential_redacted: true,
  },
  requestBodyReferences: {
    operation_id: true,
    source_pointer: true,
    state: true,
    credential_redacted: true,
  },
  diagnostics: { diagnostic_id: true, source_pointer: true, code: true },
} as const;
export const apiContractViewItemsSchema = z.union([
  z.array(
    apiContractOperationSchema.partial().required(requiredFields.operations),
  ),
  z.array(
    apiContractPathReferenceSchema
      .partial()
      .required(requiredFields.pathReferences),
  ),
  z.array(
    apiContractRequestBodyReferenceSchema
      .partial()
      .required(requiredFields.requestBodyReferences),
  ),
  z.array(
    apiContractDiagnosticSchema.partial().required(requiredFields.diagnostics),
  ),
]);
const readReport = createAnalysisViewResultReader(
  z.union([apiContractSchema, graphqlContractSchema]),
);
const selectRows = (
  report: ApiContract,
  view: z.output<typeof apiContractViewRequestSchema>,
  context: { readonly parent_evidence_id: string },
) => {
  const select = <
    Row extends Record<string, unknown>,
    Key extends keyof Row & string,
  >(
    rows: readonly Row[],
    filters: readonly [keyof Row, readonly string[] | undefined][],
    defaults: readonly string[],
    required: Readonly<Record<Key, true>>,
  ) => {
    const fields = [...(view.fields ?? defaults), ...Object.keys(required)];
    const referenceFields =
      view.collection === "path-item-references" ||
      view.collection === "request-body-references"
        ? [...fields, "reason"]
        : fields;
    return selectViewPageWithSingleRowFallback(
      rows,
      view,
      {
        matches: matchingViewFields(filters),
        project: (row) =>
          pickFields(
            row,
            row.reason === undefined ? fields : referenceFields,
          ) as Partial<Row> & Pick<Row, Key>,
      },
      context,
      `OpenAPI ${view.collection}`,
    );
  };
  if (view.collection === "operations") {
    return select(
      report.operations,
      [
        ["operation_id", view.operation_ids],
        ["operation_key", view.operation_keys],
        ["method", view.methods],
        ["path", view.paths],
        ["state", view.states],
        ["declared_id", view.declared_ids],
      ],
      ["method", "path", "declared_id"],
      requiredFields.operations,
    );
  }
  if (view.collection === "path-item-references") {
    return select(
      report.path_item_references,
      [
        ["reference_id", view.reference_ids],
        ["state", view.states],
      ],
      ["path", "reference", "target_pointer"],
      requiredFields.pathReferences,
    );
  }
  if (view.collection === "request-body-references") {
    if (report.request_body_references === undefined) return undefined;
    return select(
      report.request_body_references,
      [
        ["operation_id", view.operation_ids],
        ["state", view.states],
      ],
      [
        "method",
        "path",
        "reference",
        "target_pointer",
        "description",
        "required",
        "content_types",
      ],
      requiredFields.requestBodyReferences,
    );
  }
  return select(
    report.diagnostics,
    [["code", view.codes]],
    ["message"],
    requiredFields.diagnostics,
  );
};

export const projectApiContractView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  if (parsed.value.format === "graphql-sdl")
    return projectGraphqlContractView(parent, admitted, parsed.value);
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof apiContractViewRequestSchema>
  >(admitted, "summary", "api-contract");
  if (view === undefined)
    return invalidAnalysisView(
      "API contract inventories support summary and api-contract pages.",
    );
  const {
    operations: _operations,
    path_item_references: _references,
    request_body_references: _requestBodyReferences,
    diagnostics: _diagnostics,
    limitations,
    ...context
  } = parsed.value;
  const shared = {
    ...viewParentIdentity(parent, API_CONTRACT_OPERATION),
    limitations: boundedViewLimitations(parent, limitations),
    unknowns:
      context.source_coverage.status === "partial"
        ? [
            'This inventory is partial. Inspect limitations and diagnostics for coverage. Filter reference pages by states ["unresolved","malformed"] for retained source pointers.',
          ]
        : [],
  };
  if (view.kind === "summary")
    return ok({ ...shared, ...artifactSummaryViewFields(view, context) });
  const envelope = {
    ...shared,
    ...context,
    kind: "api-contract" as const,
    view,
  };
  const selected = selectRows(parsed.value, view, envelope);
  if (selected === undefined)
    return err(
      new AnalysisInputError(
        INSPECT_ANALYSIS_VIEW_OPERATION,
        {
          conformsToInputContract: true,
          userMessage:
            "The parent Evidence did not record operation requestBody references.",
          remediationAction:
            "Run inspect_api_contract on the original OpenAPI document to obtain this collection.",
        },
        [{ path: ["view", "collection"], reason: "invalid_value" }],
      ),
    );
  return ok({ ...envelope, ...selected });
};
