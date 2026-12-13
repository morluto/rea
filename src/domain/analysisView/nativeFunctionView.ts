import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { analysisTextPage } from "./analysisViewText.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import type { FunctionDossier } from "../native/functionDossier.js";
import { jsonValueSchema, type JsonValue } from "../jsonValue.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  createRowByteBudget,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";
import {
  ownedView,
  type AdmittedView,
  type NativeFacetAnalysisView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  completeWithinViewCoverage,
  pageViewCoverage,
} from "./analysisViewCoverage.js";

type Artifact = { readonly path: string; readonly sha256: string };

const parentFields = (
  parent: AnalysisViewParent,
  dossier: FunctionDossier,
  artifact: Artifact,
) => {
  const flow = dossier.native_value_flow;
  const api = dossier.native_api;
  const unknowns: string[] = [];
  if (flow === null) unknowns.push("native_value_flow was not recorded");
  else if (!flow.available)
    unknowns.push("native_value_flow unavailable: " + flow.reason);
  else if (flow.truncated)
    unknowns.push(
      "native_value_flow is truncated; omitted observations remain unknown",
    );
  if (api === null) unknowns.push("native_api was not recorded");
  else if (!api.available)
    unknowns.push(
      "native_api unavailable: " + api.reason,
      ...api.residual_unknowns,
    );
  return {
    ...viewParentIdentity(parent, "analyze_function"),
    procedure_address: dossier.procedure.address,
    artifact,
    limitations: uniqueSorted([
      ...parent.limitations,
      ...dossier.limitations,
      ...(flow?.limitations ?? []),
      ...(api?.available ? api.limitations : []),
    ]),
    unknowns: uniqueSorted(unknowns),
  };
};

const nativeRows = (
  dossier: FunctionDossier,
  facet: Exclude<
    NativeFacetAnalysisView["facet"],
    "procedure" | "pseudocode" | "native_api" | "value_flow_summary"
  >,
): readonly unknown[] | undefined => {
  const sourceFlow = dossier.native_value_flow;
  const flow = sourceFlow?.available ? sourceFlow : undefined;
  if (facet === "value_flow_operations") return flow?.operations;
  if (facet === "value_flow_def_use") return flow?.def_use;
  if (facet === "value_flow_effects") return flow?.effects;
  if (facet === "value_flow_parameters") return flow?.parameters;
  if (facet === "value_flow_parameter_uses") return flow?.parameter_uses;
  return dossier[facet];
};

type FacetAvailability = NonNullable<FunctionDossier["facet_availability"]>;
type FacetAvailabilityKey = keyof FacetAvailability;

/** Row facets whose provider availability is declared under another key. */
const facetAvailabilityKeys: Readonly<
  Partial<Record<string, FacetAvailabilityKey>>
> = {
  incoming_references: "references",
  outgoing_references: "references",
  referenced_strings: "strings_names",
  referenced_names: "strings_names",
  basic_blocks: "cfg",
};

const facetAvailability = (
  dossier: FunctionDossier,
  facet: string,
): FacetAvailability[FacetAvailabilityKey] | undefined =>
  dossier.facet_availability?.[
    facetAvailabilityKeys[facet] ?? (facet as FacetAvailabilityKey)
  ];

/** Reasons the provider declared row facets unavailable; empty rows there are not observations. */
const unavailableFacetUnknowns = (dossier: FunctionDossier): string[] => {
  const availability = dossier.facet_availability;
  if (availability === undefined) return [];
  return Object.entries(availability).flatMap(([facet, status]) =>
    status.available ? [] : [`${facet} unavailable: ${status.reason}`],
  );
};

/** Optional dossier records; the native facet path reports them "not recorded" when omitted. */
const optionalFacets = [
  "unresolved_calls",
  "swift_string_literals",
  "swift_string_literal_omissions",
] as const;

/** Omitted optional records are unknown, not empty, so the summary names them. */
const unrecordedFacetUnknowns = (dossier: FunctionDossier): string[] =>
  optionalFacets.flatMap((facet) =>
    dossier[facet] === undefined ? [`${facet} not recorded`] : [],
  );

/** Compact dossier summary: identity, pseudocode size, facet counts and value-flow availability. */
const summarizeDossier = (dossier: FunctionDossier) => {
  const sourceFlow = dossier.native_value_flow;
  const flow = sourceFlow?.available ? sourceFlow : undefined;
  // A count is unknown, not zero, when the provider declared its facet unavailable.
  const count = (facet: Parameters<typeof nativeRows>[1]): number | null =>
    facetAvailability(dossier, facet)?.available === false
      ? null
      : (nativeRows(dossier, facet)?.length ?? null);
  return {
    procedure: {
      name: dossier.procedure.name,
      address: dossier.procedure.address,
    },
    pseudocode: {
      available:
        dossier.facet_availability?.pseudocode?.available ??
        dossier.pseudocode.length > 0,
      code_units: dossier.pseudocode.length,
    },
    value_flow: {
      available: flow !== undefined,
      // Unavailable value-flow examined nothing: whether it would be
      // truncated is unknown, not false.
      truncated: flow === undefined ? null : flow.truncated,
    },
    facet_availability: dossier.facet_availability ?? null,
    counts: {
      assembly: count("assembly"),
      basic_blocks: count("basic_blocks"),
      comments: count("comments"),
      callers: count("callers"),
      callees: count("callees"),
      incoming_references: count("incoming_references"),
      outgoing_references: count("outgoing_references"),
      // An omitted optional record is unknown, not zero.
      unresolved_calls: dossier.unresolved_calls?.length ?? null,
      referenced_strings: count("referenced_strings"),
      referenced_names: count("referenced_names"),
      swift_string_literals: dossier.swift_string_literals?.length ?? null,
      swift_string_literal_omissions:
        dossier.swift_string_literal_omissions?.length ?? null,
      prototype_conflicts: dossier.native_api?.available
        ? (dossier.native_api.prototype_conflicts?.length ?? null)
        : null,
      // Value-flow rows are unknown, not zero, when value flow was not recorded
      // or the provider declared it unavailable; parentFields names which.
      value_flow_operations: flow?.operations.length ?? null,
      value_flow_def_use: flow?.def_use.length ?? null,
      value_flow_effects: flow?.effects.length ?? null,
      value_flow_parameters: flow?.parameters.length ?? null,
      value_flow_parameter_uses: flow?.parameter_uses.length ?? null,
    },
    limitation_count: dossier.limitations.length,
  };
};

const valueFlowStatus = (flow: FunctionDossier["native_value_flow"]) => {
  if (flow === null) return { available: false, reason: "not recorded" };
  if (!flow.available) return { available: false, reason: flow.reason };
  return {
    available: true,
    provenance: flow.provenance,
    truncated: flow.truncated,
    omitted_operations_lower_bound: flow.omitted_operations_lower_bound,
    known_omitted_inputs: flow.known_omitted_inputs,
    known_omitted_edges: flow.known_omitted_edges,
    operations: flow.operations.length,
    def_use: flow.def_use.length,
    effects: flow.effects.length,
    parameters: flow.parameters.length,
    parameter_uses: flow.parameter_uses.length,
  };
};

const nativeRowPage = (
  view: NativeFacetAnalysisView,
  rows: readonly unknown[],
  common: ReturnType<typeof parentFields>,
) => {
  const envelope = {
    kind: "native" as const,
    view,
    item: [],
    coverage: WIDEST_VIEW_PAGE_COVERAGE,
    ...common,
  } as unknown as JsonValue;
  const budget = createRowByteBudget(envelope, "retain");
  const items: JsonValue[] = [];
  const start = Math.min(view.offset, rows.length);
  const end = Math.min(rows.length, start + view.limit);
  for (let index = start; index < end && budget.canAdmitMore(); index += 1) {
    const item = jsonValueSchema.parse(rows[index]);
    if (budget.admit(item)) items.push(item);
  }
  return ok({
    kind: "native" as const,
    view,
    item: items,
    coverage: pageViewCoverage(view.offset, items.length, rows.length),
    ...common,
  });
};

/** Project bounded native function facets from complete retained Evidence without reanalysis. */
export const projectNativeFunctionView = (
  parent: AnalysisViewParent,
  dossier: FunctionDossier,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView | NativeFacetAnalysisView>(
    admitted,
    "summary",
    "native",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "analyze_function Evidence requires a native or summary view.",
    );
  const artifact = parent.artifact;
  if (!artifact)
    return invalidAnalysisViewSubject(
      "Native function Evidence requires an artifact-bound subject.",
    );
  const common = parentFields(parent, dossier, artifact);
  if (view.kind === "summary") {
    const summary = summarizeDossier(dossier);
    const unknowns = uniqueSorted([
      ...common.unknowns,
      ...unavailableFacetUnknowns(dossier),
      ...unrecordedFacetUnknowns(dossier),
    ]);
    return completeSummaryView({ ...common, unknowns }, view, summary);
  }
  const availability = facetAvailability(dossier, view.facet);
  if (availability?.available === false)
    common.unknowns = uniqueSorted([...common.unknowns, availability.reason]);
  const facetPage = (item: unknown, coverage = completeWithinViewCoverage(1)) =>
    ok({
      kind: "native" as const,
      view,
      item: jsonValueSchema.parse(item),
      coverage,
      ...common,
    });
  if (availability?.available === false) return facetPage(availability);
  const flow = dossier.native_value_flow;
  if (
    view.facet === "procedure" ||
    view.facet === "native_api" ||
    view.facet === "value_flow_summary"
  ) {
    if (view.offset !== 0)
      return invalidAnalysisView("Singleton native facets require offset 0.");
    if (view.facet === "procedure") return facetPage(dossier.procedure);
    if (view.facet === "native_api")
      return facetPage(
        dossier.native_api ?? { available: false, reason: "not recorded" },
      );
    return facetPage(valueFlowStatus(flow));
  }
  if (view.facet === "pseudocode") {
    const page = analysisTextPage(dossier.pseudocode, view.offset, view.limit);
    return page.ok
      ? ok({ kind: "native" as const, view, ...page.value, ...common })
      : page;
  }
  const rows = nativeRows(dossier, view.facet);
  if (rows === undefined)
    return facetPage({
      available: false,
      // Only value-flow facets inherit the value-flow failure reason; an
      // older dossier simply has no unresolved_calls record, and a target
      // whose provider does not decode Swift literals has no such record.
      reason:
        view.facet.startsWith("value_flow_") && flow?.available === false
          ? flow.reason
          : "not recorded",
    });
  return nativeRowPage(view, rows, common);
};
