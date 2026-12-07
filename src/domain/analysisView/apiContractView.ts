import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { graphqlContractSchema } from "../apiContract/graphqlContract.js";
import { projectGraphqlContractView } from "./graphqlContractView.js";
import { z } from "zod";
import {
  apiContractSchema,
  apiContractOperationSchema,
  apiContractPathReferenceSchema,
  apiContractDiagnosticSchema,
  API_CONTRACT_OPERATION,
  type ApiContract,
} from "../apiContract/apiContract.js";
import { apiContractViewRequestSchema } from "../apiContract/apiContractQuery.js";
import { ok } from "../result.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  boundedViewLimitations,
  selectedViewPage,
} from "./analysisViewCoverage.js";
import { matchingViewFields, pickFields } from "./selectViewRows.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
  type ByteBoundedPageOwner,
} from "./byteBoundedViewRows.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";

export const apiContractViewContextSchema = apiContractSchema.omit({
  operations: true,
  path_item_references: true,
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
    apiContractDiagnosticSchema.partial().required(requiredFields.diagnostics),
  ),
]);
const readReport = createAnalysisViewResultReader(
  z.union([apiContractSchema, graphqlContractSchema]),
);
const selectRows = (
  report: ApiContract,
  view: z.output<typeof apiContractViewRequestSchema>,
  owner: ByteBoundedPageOwner,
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
    return selectByteBoundedViewRows(
      rows,
      view,
      {
        matches: matchingViewFields(filters),
        project: (row) => {
          const selected = pickFields(row, fields) as Partial<Row> &
            Pick<Row, Key>;
          if (
            view.collection === "path-item-references" &&
            row.reason !== undefined
          )
            Object.assign(selected, { reason: row.reason });
          return selected;
        },
      },
      owner,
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
  return select(
    report.diagnostics,
    [["code", view.codes]],
    ["message"],
    requiredFields.diagnostics,
  );
};

/** Queries borrow completed declarations; an exhausted page never upgrades source completeness. */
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
            'This inventory is partial. Inspect limitations for coverage and query path-item-references with states ["unresolved","malformed"] and diagnostics for any retained source pointers.',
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
  const selected = selectRows(
    parsed.value,
    view,
    byteBoundedItemsPageOwner(
      parent.evidenceId,
      `OpenAPI ${view.collection}`,
      envelope,
    ),
  );
  if (!selected.ok) return selected;
  return ok({ ...envelope, ...selectedViewPage(view.offset, selected.value) });
};
