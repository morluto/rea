import { artifactSummaryViewFields } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";
import {
  graphqlContractSchema,
  graphqlTypeSchema,
  graphqlFieldSchema,
  graphqlDefinitionSchema,
  graphqlReferenceSchema,
  graphqlSpreadSchema,
  graphqlDiagnosticSchema,
  type GraphqlContract,
} from "../apiContract/graphqlContract.js";
import { graphqlContractViewRequestSchema } from "../apiContract/graphqlContractQuery.js";
import type { JsonValue } from "../jsonValue.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  boundedViewLimitations,
  selectedViewPage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
  type ByteBoundedPageOwner,
} from "./byteBoundedViewRows.js";
import { pickFields, filterSet } from "./selectViewRows.js";

export const graphqlContractViewContextSchema = graphqlContractSchema.omit({
  types: true,
  fields: true,
  definitions: true,
  references: true,
  fragment_spreads: true,
  diagnostics: true,
  limitations: true,
});
const requiredFields = {
  types: { type_id: true, source: true },
  fields: { field_id: true, owner_type_id: true, source: true },
  definitions: { definition_id: true, source: true },
  references: {
    reference_id: true,
    definition_id: true,
    source: true,
    state: true,
    reason: true,
  },
  fragment_spreads: {
    spread_id: true,
    definition_id: true,
    source: true,
    state: true,
  },
  diagnostics: {
    diagnostic_id: true,
    source: true,
    source_role: true,
    code: true,
  },
} as const;
export const graphqlContractViewItemsSchema = z.union([
  z.array(graphqlTypeSchema.partial().required(requiredFields.types)),
  z.array(graphqlFieldSchema.partial().required(requiredFields.fields)),
  z.array(
    graphqlDefinitionSchema.partial().required(requiredFields.definitions),
  ),
  z.array(graphqlReferenceSchema.partial().required(requiredFields.references)),
  z.array(
    graphqlSpreadSchema.partial().required(requiredFields.fragment_spreads),
  ),
  z.array(
    graphqlDiagnosticSchema.partial().required(requiredFields.diagnostics),
  ),
]);
type View = z.output<typeof graphqlContractViewRequestSchema>;
/** Scan retained facts once; allocate projections only for the selected page. */
const createRowSelector =
  (view: View, owner: ByteBoundedPageOwner) =>
  <Row extends object, Key extends keyof Row & string>(
    rows: readonly Row[],
    filters: Partial<Record<keyof Row, ReadonlySet<string> | undefined>>,
    defaults: readonly string[],
    required: Readonly<Record<Key, true>>,
  ) => {
    const keys = new Set<string>(view.fields ?? defaults);
    for (const key of Object.keys(required)) keys.add(key);
    const activeFilters = Object.entries(filters).filter(
      (entry): entry is [keyof Row & string, ReadonlySet<string>] =>
        entry[1] !== undefined,
    );
    const matches =
      activeFilters.length === 0
        ? undefined
        : (row: Row) => {
            for (let i = 0; i < activeFilters.length; i += 1) {
              const [key, selected] = activeFilters[i]!;
              const value = row[key];
              if (typeof value !== "string" || !selected.has(value))
                return false;
            }
            return true;
          };
    return selectByteBoundedViewRows(
      rows,
      view,
      {
        matches,
        project: (row) =>
          pickFields(row as Record<string, unknown>, keys) as Partial<Row> &
            Pick<Row, Key>,
      },
      owner,
    );
  };

const referenceDefaults = [
  "field_name",
  "response_key",
  "parent_type_name",
  "schema_field_id",
  "result_type",
  "parent_reference_id",
] as const;

const selectRows = (
  report: GraphqlContract,
  view: View,
  owner: ByteBoundedPageOwner,
) => {
  const select = createRowSelector(view, owner);
  switch (view.collection) {
    case "types":
      return select(
        report.types,
        {
          type_id: filterSet(view.type_ids),
          name: filterSet(view.names),
        },
        ["name", "kind", "extension"],
        requiredFields.types,
      );
    case "fields":
      return select(
        report.fields,
        {
          field_id: filterSet(view.field_ids),
          field_key: filterSet(view.field_keys),
          owner_type_name: filterSet(view.owner_type_names),
        },
        ["field_key", "kind", "type_ref"],
        requiredFields.fields,
      );
    case "definitions":
      return select(
        report.definitions,
        {
          definition_id: filterSet(view.definition_ids),
          name: filterSet(view.names),
          kind: filterSet(view.kinds),
        },
        ["name", "kind", "type_condition"],
        requiredFields.definitions,
      );
    case "references":
      return select(
        report.references,
        {
          reference_id: filterSet(view.reference_ids),
          definition_id: filterSet(view.definition_ids),
          schema_field_id: filterSet(view.schema_field_ids),
          state: filterSet(view.states),
        },
        referenceDefaults,
        requiredFields.references,
      );
    case "fragment-spreads":
      return select(
        report.fragment_spreads,
        {
          definition_id: filterSet(view.definition_ids),
          name: filterSet(view.names),
          state: filterSet(view.states),
        },
        [
          "name",
          "target_definition_id",
          "matching_definitions",
          "parent_reference_id",
        ],
        requiredFields.fragment_spreads,
      );
    case "diagnostics":
      return select(
        report.diagnostics,
        {
          code: filterSet(view.codes),
        },
        ["message"],
        requiredFields.diagnostics,
      );
  }
};

/** Source coverage and unknown bindings remain independent of page exhaustion. */
export const projectGraphqlContractView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
  report: GraphqlContract,
) => {
  const view = ownedView<SummaryAnalysisView | View>(
    admitted,
    "summary",
    "graphql-contract",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "GraphQL inventories support summary and graphql-contract pages.",
    );
  const {
    types: _types,
    fields: _fields,
    definitions: _definitions,
    references: _references,
    fragment_spreads: _spreads,
    diagnostics: _diagnostics,
    limitations,
    ...context
  } = report;
  const shared = {
    ...viewParentIdentity(parent, "inspect_api_contract"),
    limitations: boundedViewLimitations(parent, limitations),
    unknowns:
      context.source_coverage.status === "partial"
        ? [
            "Unresolved bindings, fragment edges or unavailable parsing/model stages limit this inventory; inspect references, fragment-spreads and diagnostics.",
          ]
        : [],
  };
  if (view.kind === "summary")
    return ok({ ...shared, ...artifactSummaryViewFields(view, context) });
  const envelope = { ...shared, ...context, view };
  const selected = selectRows(report, view, {
    parentEvidenceId: parent.evidenceId,
    envelope: {
      ...envelope,
      items: [],
      coverage: PLACEHOLDER_COVERAGE,
    } as JsonValue,
    facet: `GraphQL ${view.collection}`,
  });
  if (!selected.ok) return selected;
  return ok({
    ...envelope,
    ...selectedViewPage(view.offset, selected.value),
  });
};
