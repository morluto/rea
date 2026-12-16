import { completeSummaryView } from "./analysisViewBase.js";
import type { JsonValue } from "../jsonValue.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRowsWithSingleRowFallback,
} from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  filterSet,
  pickSourceOrderedFields,
  selectViewRows,
} from "./selectViewRows.js";
import { appendToMapList } from "../appendToMapList.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import {
  managedMemberInspectionSchema,
  type ManagedMemberInspection,
} from "../managed/managedArtifact.js";
import { ok } from "../result.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import { pageViewCoverage } from "./analysisViewCoverage.js";
import { z } from "zod";
import { managedMembersViewRequestSchema } from "./managedMemberViewSchemas.js";
import { managedViewIdentityUnknowns } from "./managedArtifactView.js";
import {
  createReportProjector,
  validateAnalysisViewSubject,
} from "./analysisViewParent.js";
import { validateManagedTokenScope } from "../managed/managedInspectionEvidence.js";

import type {
  ManagedMembersViewRequest,
  ManagedMemberSummary,
  ManagedMemberCollection as MemberCollection,
  ManagedMemberViewRow as Row,
} from "./managedMemberViewSchemas.js";

export const MANAGED_MEMBER_SCOPE_GUIDANCE = {
  selectedNominalRows:
    "Named type rows, exported types, fields, methods, call edges, field accesses and user strings follow the declaring-type selection; member references cover only rows referenced by selected method bodies.",
  unresolvedTypeRows:
    "Unresolved TypeDef coordinates cover the assembly-wide name scan.",
  unresolvedMethodRows:
    "Unresolved MethodDef coordinates follow the recorded source method interval and any declaring-type selection.",
  unexaminedMethodRows:
    "MethodDef name coordinates are unavailable in this capacity recovery.",
} as const;

type Selection<C extends MemberCollection, T extends Row, K extends keyof T> = {
  readonly collection: C;
  readonly rows: readonly T[] | null | undefined;
  readonly identity: readonly K[];
  readonly name?: keyof T;
  readonly declaringType?: keyof T;
};

interface CollectionFilterIndex {
  readonly byValue: ReadonlyMap<string, readonly number[]>;
  readonly unresolved: number;
}

const managedViewIndexes = new WeakMap<
  readonly object[],
  Map<PropertyKey, CollectionFilterIndex>
>();

const getCollectionFilterIndex = <T extends Row>(
  cacheOwner: object,
  rows: readonly T[],
  key: keyof T,
): CollectionFilterIndex | undefined => {
  if (!isImmutableJsonSnapshot(cacheOwner)) return undefined;
  let indexes = managedViewIndexes.get(rows);
  if (indexes === undefined) {
    indexes = new Map();
    managedViewIndexes.set(rows, indexes);
  }
  const cached = indexes.get(key);
  if (cached !== undefined) return cached;
  const byValue = new Map<string, number[]>();
  let unresolved = 0;
  for (const [index, row] of rows.entries()) {
    const value = row[key];
    if (typeof value !== "string") unresolved += 1;
    else {
      appendToMapList(byValue, value, index);
    }
  }
  const built = { byValue, unresolved };
  indexes.set(key, built);
  return built;
};

const collectionPage = (
  report: ManagedMemberInspection,
  view: ManagedMembersViewRequest,
) => {
  const { collection } = view;
  const select = <C extends MemberCollection, T extends Row, K extends keyof T>(
    source: Selection<C, T, K>,
  ) => selectRows(source, view, report);
  switch (collection) {
    case "types":
    case "exported_types":
      return select<
        typeof collection,
        NonNullable<ManagedMemberInspection[typeof collection]>[number],
        "token" | "row_offset"
      >({
        collection,
        rows: report[collection],
        identity: ["token", "row_offset"],
        name: "name",
      });
    case "fields":
    case "methods":
      return select<
        typeof collection,
        ManagedMemberInspection[typeof collection][number],
        "token" | "row_offset" | "declaring_type_token"
      >({
        collection,
        rows: report[collection],
        identity: ["token", "row_offset", "declaring_type_token"],
        name: "name",
        declaringType: "declaring_type",
      });
    case "member_refs":
      return select({
        collection,
        rows: report.member_refs,
        identity: ["token", "row_offset", "parent_token"],
        name: "name",
        declaringType: "parent_name",
      });
    case "call_edges":
      return select({
        collection,
        rows: report.call_edges,
        identity: ["caller_token", "il_offset", "target_token", "opcode"],
        name: "target_name",
        declaringType: "target_declaring_type",
      });
    case "field_accesses":
      return select({
        collection,
        rows: report.field_accesses,
        identity: ["method_token", "il_offset", "field_token", "opcode"],
        name: "field_name",
        declaringType: "field_declaring_type",
      });
    case "user_strings":
      return select({
        collection,
        rows: report.user_strings?.literals,
        identity: ["token", "offset"],
      });
    case "class_layouts":
      return select({
        collection,
        rows: report.layout_declarations?.classes,
        identity: ["token", "row_offset", "parent_row", "type_token"],
        name: "type_name",
      });
    case "field_layouts":
      return select({
        collection,
        rows: report.layout_declarations?.fields,
        identity: [
          "token",
          "row_offset",
          "field_row",
          "field_token",
          "declaring_type_token",
        ],
        name: "field_name",
        declaringType: "declaring_type",
      });
    case "unresolved_definitions":
      return sliceMemberRows(
        collection,
        report.unresolved_definitions?.rows,
        view,
      );
  }
};

const sliceMemberRows = <C extends MemberCollection, T extends Row>(
  collection: C,
  rows: readonly T[] | undefined,
  view: { readonly offset: number; readonly limit: number },
) =>
  rows === undefined
    ? null
    : {
        page: {
          collection,
          rows: rows.slice(view.offset, view.offset + view.limit),
        },
        total: rows.length,
      };

/** Keep only one page while counting matches; never copy the matched inventory. */
const selectRows = <
  C extends MemberCollection,
  T extends Row,
  K extends keyof T,
>(
  source: Selection<C, T, K>,
  view: ManagedMembersViewRequest,
  cacheOwner: ManagedMemberInspection,
) => {
  const rows = source.rows;
  if (rows == null) return null;
  const names = filterSet("names" in view ? view.names : undefined);
  const declaringTypes = filterSet(
    "declaring_types" in view ? view.declaring_types : undefined,
  );
  const fields = filterSet<string>("fields" in view ? view.fields : undefined);
  const filtering = names !== undefined || declaringTypes !== undefined;
  if (!filtering && fields === undefined)
    return sliceMemberRows(source.collection, rows, view);
  // Every projected row retains its parsed identity fields.
  if (fields !== undefined)
    for (const key of source.identity) fields.add(String(key));
  const project = (row: T, source_index: number) =>
    Object.assign(
      pickSourceOrderedFields(row, fields) as Partial<T> & Pick<T, K>,
      { source_index },
    );
  const page = (
    selected: { rows: ReturnType<typeof project>[]; total: number },
    unresolved: number,
  ) => ({
    page: {
      collection: source.collection,
      rows: selected.rows,
      source_count: rows.length,
      unresolved_filter_rows: unresolved,
    },
    total: selected.total,
  });
  if (names?.size === 0 || declaringTypes?.size === 0)
    return page({ rows: [], total: 0 }, 0);

  const filterKey =
    declaringTypes === undefined
      ? source.name
      : names === undefined
        ? source.declaringType
        : undefined;
  const filter = names ?? declaringTypes;
  if (filterKey !== undefined && filter?.size === 1) {
    const index = getCollectionFilterIndex(cacheOwner, rows, filterKey);
    const value = filter.values().next().value;
    if (index !== undefined && value !== undefined)
      return page(
        selectViewRows(
          rows,
          view,
          undefined,
          project,
          index.byValue.get(value) ?? [],
        ),
        index.unresolved,
      );
  }

  // Combined and multi-value filters count unresolved candidates across the source.
  let unresolved = 0;
  const matches = filtering
    ? (row: T) => {
        const name = matchesField(row, source.name, names);
        const declaringType = matchesField(
          row,
          source.declaringType,
          declaringTypes,
        );
        if (name === false || declaringType === false) return false;
        if (name !== null && declaringType !== null) return true;
        unresolved++;
        return false;
      }
    : undefined;
  return page(selectViewRows(rows, view, matches, project), unresolved);
};

const matchesField = <T extends Row>(
  row: T,
  key: keyof T | undefined,
  selection: ReadonlySet<string> | undefined,
): boolean | null => {
  if (selection === undefined) return true;
  const value = key === undefined ? undefined : row[key];
  return typeof value === "string" ? selection.has(value) : null;
};

/** Everything but the member collections, which are replaced by their counts. */
const summarizeMembers = (
  report: ManagedMemberInspection,
): ManagedMemberSummary => {
  const {
    types,
    exported_types,
    fields,
    methods,
    member_refs,
    call_edges,
    field_accesses,
    user_strings,
    unresolved_definitions,
    layout_declarations,
    ...identity
  } = report;
  return {
    ...identity,
    ...(unresolved_definitions === undefined
      ? {}
      : {
          unresolved_method_names_examined:
            unresolved_definitions.method_names_examined,
        }),
    user_strings:
      user_strings === null
        ? null
        : { state: user_strings.state, issues: user_strings.issues },
    ...(layout_declarations === undefined
      ? {}
      : {
          layout_declarations:
            layout_declarations === null
              ? null
              : {
                  state: layout_declarations.state,
                  issues: layout_declarations.issues,
                },
        }),
    reported_counts: {
      types: types.length,
      exported_types: exported_types?.length ?? null,
      fields: fields.length,
      methods: methods.length,
      member_refs: member_refs.length,
      call_edges: call_edges.length,
      field_accesses: field_accesses.length,
      user_strings: user_strings?.literals.length ?? null,
      ...(layout_declarations === undefined
        ? {}
        : {
            class_layouts: layout_declarations?.classes.length ?? null,
            field_layouts: layout_declarations?.fields.length ?? null,
          }),
      ...(unresolved_definitions === undefined
        ? {}
        : { unresolved_definitions: unresolved_definitions.rows.length }),
    },
  };
};

/** Project authenticated member Evidence without reading a path or invoking a provider. */
export const projectManagedMemberView = createReportProjector(
  managedMemberInspectionSchema,
  ["summary", "managed-members"],
  "Managed member inspection supports summary and managed-members views.",
  (
    parent,
    view:
      | SummaryAnalysisView
      | z.output<typeof managedMembersViewRequestSchema>,
    report,
  ) => {
    // Match the public view boundary's subject check before scope validation.
    const identity = validateAnalysisViewSubject(
      parent.subject,
      report.artifact.sha256,
    );
    if (!identity.ok) return identity;
    const scope = validateManagedTokenScope(
      report,
      parent.operation,
      parent.evidenceId,
    );
    if (!scope.ok) return scope;
    const coordinates = report.unresolved_definitions;
    const shared = {
      ...viewParentIdentity(parent, "inspect_managed_members"),
      artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
      limitations: uniqueSorted([...parent.limitations, ...report.limitations]),
      unknowns: [
        "Collection counts and pages cover producer-returned rows; member completeness remains the original coverage, not an absence claim about unreturned rows.",
        ...(report.selection === null
          ? []
          : [MANAGED_MEMBER_SCOPE_GUIDANCE.selectedNominalRows]),
        ...(coordinates === undefined
          ? []
          : [
              MANAGED_MEMBER_SCOPE_GUIDANCE.unresolvedTypeRows,
              coordinates.method_names_examined
                ? MANAGED_MEMBER_SCOPE_GUIDANCE.unresolvedMethodRows
                : MANAGED_MEMBER_SCOPE_GUIDANCE.unexaminedMethodRows,
            ]),
        ...managedViewIdentityUnknowns(
          parent,
          report.identity_scope.requires_mvid,
        ),
      ],
    };
    if (view.kind === "summary") {
      const summary = summarizeMembers(report);
      const total = Object.values(summary.reported_counts).reduce<number>(
        (sum, count) => sum + (count ?? 0),
        0,
      );
      return completeSummaryView(shared, view, summary, total);
    }
    const selected = collectionPage(report, view);
    if (selected === null)
      return invalidAnalysisView(
        view.collection === "unresolved_definitions"
          ? "The parent Evidence did not record unresolved_definitions. Repeat inspect_managed_members to obtain checked coordinates."
          : `The parent Evidence did not examine ${view.collection}; repeat inspect_managed_members with the current runtime to record it.`,
        "collection",
      );
    const { page, total } = selected;
    if (
      "unresolved_filter_rows" in page &&
      page.unresolved_filter_rows !== undefined &&
      page.unresolved_filter_rows > 0
    )
      shared.unknowns.push(
        `${page.unresolved_filter_rows} source rows have unknown requested names or declaring types and may match the filters; the matched total excludes them.`,
      );
    const envelope = {
      kind: "managed-members" as const,
      view,
      ...shared,
      module: report.module,
      signature_resolution: report.signature_resolution,
      nesting_read: report.nesting_read,
      identity_scope: report.identity_scope,
      selection: report.selection,
      method_rows: report.method_rows,
      ...(view.collection === "unresolved_definitions" &&
      coordinates !== undefined
        ? {
            unresolved_method_names_examined: coordinates.method_names_examined,
          }
        : {}),
      source_metadata_status: report.metadata.status,
      ...(report.metadata.unresolved_module_name === undefined
        ? {}
        : {
            unresolved_module_name: report.metadata.unresolved_module_name,
          }),
      source_coverage:
        view.collection === "user_strings" && report.user_strings !== null
          ? {
              state: report.user_strings.state,
              issues: report.user_strings.issues,
            }
          : (view.collection === "class_layouts" ||
                view.collection === "field_layouts") &&
              report.layout_declarations != null
            ? {
                state: report.layout_declarations.state,
                issues: report.layout_declarations.issues,
              }
            : report.coverage,
    };
    type PageRow = (typeof page.rows)[number];
    const bounded = selectByteBoundedViewRowsWithSingleRowFallback<
      PageRow,
      PageRow
    >(
      page.rows,
      { offset: 0, limit: page.rows.length },
      { matches: undefined, project: (row) => row },
      {
        parentEvidenceId: parent.evidenceId,
        envelope: {
          ...envelope,
          page: { ...page, rows: [] },
          coverage: PLACEHOLDER_COVERAGE,
        } as unknown as JsonValue,
        facet: `managed ${view.collection}`,
      },
    );
    // Every selection owns its row array. Keep the collection-specific row type.
    page.rows.length = bounded.rows.length;
    return ok({
      ...envelope,
      page,
      coverage: pageViewCoverage(view.offset, page.rows.length, total),
    });
  },
);
