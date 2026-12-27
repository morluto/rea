import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { appendToMapList } from "../appendToMapList.js";
import { completeSummaryView } from "./analysisViewBase.js";
import {
  analysisViewInputError,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import {
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "../immutableJson.js";
import type { BinaryLayout } from "../native/binaryLayout.js";
import { err, ok, type Result } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type {
  AdmittedView,
  FacetAnalysisView,
  ItemAnalysisView,
  PageAnalysisView,
  SummaryAnalysisView,
} from "./analysisViewShape.js";
import { assertOwnedView } from "./analysisViewShape.js";
import {
  artifactReportContext,
  boundedViewMessages,
  completeWithinViewCoverage as completeCoverage,
} from "./analysisViewCoverage.js";

type LayoutName = BinaryLayout["sections"][number]["name"];
type NamedLayoutRows = readonly { readonly name: LayoutName }[];

const LAYOUT_NAMES_PER_CHECKPOINT = 128;

const layoutUnknowns = (layout: BinaryLayout): readonly string[] => {
  const unknowns = [
    "runtime_load_base is unknown",
    "entry_point.execution_status is unknown",
    "relocation_inventory_completeness is unknown",
    "linkage.convenience_maps_completeness is unknown",
    "linkage.runtime_library_paths are unknown",
  ];
  if (layout.mitigations.nx_indicator === null)
    unknowns.push("mitigations.nx_indicator is unknown");
  if (layout.mitigations.relro === null)
    unknowns.push("mitigations.relro is unknown");
  return unknowns;
};

const layoutNameIndexes = new WeakMap<
  NamedLayoutRows,
  ReadonlyMap<string, readonly number[]>
>();

function* namedRowIndices(
  rows: NamedLayoutRows,
  name: string,
): Generator<void, readonly number[]> {
  const bytes = Buffer.from(name, "utf8");
  if (bytes.toString("utf8") !== name) return [];
  const encoded = bytes.toString("base64");
  const indexed = layoutNameIndexes.get(rows);
  if (indexed !== undefined) return indexed.get(encoded) ?? [];

  const built = isImmutableJsonSnapshot(rows)
    ? new Map<string, number[]>()
    : undefined;
  const matches: number[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (index > 0 && index % LAYOUT_NAMES_PER_CHECKPOINT === 0) yield;
    const { bytes_base64, unknown_reason } = rows[index]!.name;
    if (unknown_reason !== null || bytes_base64 === null) continue;
    if (built !== undefined) appendToMapList(built, bytes_base64, index);
    else if (bytes_base64 === encoded) matches.push(index);
  }
  yield;
  if (built === undefined) return matches;
  layoutNameIndexes.set(rows, built);
  return built.get(encoded) ?? [];
}

function* selectNamed<Row extends { readonly name: LayoutName }>(
  collection: "sections" | "symbols",
  rows: readonly Row[],
  name: string,
): Generator<void, Result<Row, AnalysisError>> {
  const matches = yield* namedRowIndices(rows, name);
  if (matches.length === 1) return ok(rows[matches[0]!]!);
  if (matches.length === 0)
    return invalidAnalysisView(
      `No ${collection} named ${JSON.stringify(name)}. Collection has ${String(rows.length)} entries; page it to inspect exact indexes and names.`,
      "selector",
      "name",
    );
  return err(
    analysisViewInputError([
      {
        path: ["view", "selector", "name"],
        reason: "invalid_value",
        message: `Multiple ${collection} named ${JSON.stringify(name)}; select one by index.`,
        expected: matches.map((index) => ({ index })),
      },
    ]),
  );
}

const selectIndexed = <Row>(
  collection: "sections" | "symbols",
  rows: readonly Row[],
  index: number,
): Result<Row, AnalysisError> => {
  const row = rows[index];
  if (row !== undefined) return ok(row);
  if (rows.length === 0)
    return invalidAnalysisView(
      `No retained ${collection} entries can be selected by index.`,
      "selector",
      "index",
    );
  return err(
    analysisViewInputError([
      {
        path: ["view", "selector", "index"],
        reason: "out_of_range",
        message: `${collection} index ${String(index)} is outside 0..${String(rows.length - 1)} (${String(rows.length)} entries).`,
        minimum: 0,
        maximum: rows.length - 1,
      },
    ]),
  );
};

const parentFields = (parent: AnalysisViewParent, layout: BinaryLayout) => ({
  ...artifactReportContext(parent, "inspect_binary_layout", layout),
  unknowns: boundedViewMessages(
    layoutUnknowns(layout),
    parent.evidenceId,
    "unknowns",
  ),
});

const layoutSummary = (layout: BinaryLayout) => ({
  bytes: layout.artifact.bytes,
  format: layout.format,
  architecture: layout.architecture,
  image_type: layout.image_type,
  entry: layout.entry_point,
  counts: {
    sections: layout.sections.length,
    segments: layout.segments.length,
    symbols: layout.symbols.length,
    relocations: layout.relocations.length,
  },
  limitation_count: layout.limitations.length,
});

const OTHER_VIEW_REQUIREMENTS: ReadonlyMap<AdmittedView["kind"], string> =
  new Map([
    ["native", "Native views require analyze_function Evidence."],
    ["inventory", "Inventory views require artifact Evidence."],
    ["wasm", "WASM views require inspect_wasm_artifact Evidence."],
    ["evm", "EVM views require inspect_evm_interface Evidence."],
  ]);

export function* projectBinaryLayoutViewSteps(
  parent: AnalysisViewParent,
  layout: BinaryLayout,
  view: AdmittedView,
) {
  const shared = parentFields(parent, layout);
  const requirement = OTHER_VIEW_REQUIREMENTS.get(view.kind);
  if (requirement !== undefined) return invalidAnalysisView(requirement);
  if (view.kind === "summary") {
    assertOwnedView<SummaryAnalysisView>(view, "summary");
    const examined =
      layout.sections.length +
      layout.segments.length +
      layout.symbols.length +
      layout.relocations.length;
    return completeSummaryView(shared, view, layoutSummary(layout), examined);
  }
  if (view.kind === "facet") {
    assertOwnedView<FacetAnalysisView>(view, "facet");
    return ok({
      kind: "facet" as const,
      view,
      facet: view.facet === "mitigations" ? layout.mitigations : layout.linkage,
      coverage: completeCoverage(1),
      ...shared,
    });
  }
  if (view.kind !== "item" && view.kind !== "page")
    return invalidAnalysisView(
      "Layout views require summary, facet, item or page selections.",
    );
  assertOwnedView<ItemAnalysisView | PageAnalysisView>(view, "item", "page");
  if (view.collection === "modules")
    return invalidAnalysisView(
      "modules collection applies to analyze_javascript_application Evidence.",
    );
  if (view.kind === "item" && "name" in view.selector)
    immutableJsonSnapshotMember(layout, view.collection);
  const rows = layout[view.collection];
  if (view.kind === "item") {
    const selected = yield* selectLayoutItem(
      view.collection,
      rows,
      view.selector,
    );
    if (!selected.ok) return selected;
    return ok({
      kind: "item" as const,
      view,
      item: selected.value,
      coverage: completeCoverage(1),
      ...shared,
    });
  }
  const base = { kind: "page" as const, view, ...shared };
  type Row = (typeof rows)[number];
  const page = selectViewPageWithSingleRowFallback<Row, Row>(
    rows,
    view,
    { matches: undefined, project: (row) => row },
    base,
    `binary layout ${view.collection}`,
  );
  return ok({ ...base, ...page });
}

export const projectBinaryLayoutView = (
  parent: AnalysisViewParent,
  layout: BinaryLayout,
  view: AdmittedView,
) => {
  const steps = projectBinaryLayoutViewSteps(parent, layout, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

function* selectLayoutItem(
  collection: "sections" | "symbols",
  rows: ReadonlyArray<BinaryLayout["sections" | "symbols"][number]>,
  selector: ItemAnalysisView["selector"],
) {
  if ("index" in selector)
    return selectIndexed(collection, rows, selector.index);
  if ("name" in selector)
    return yield* selectNamed(collection, rows, selector.name);
  return invalidAnalysisView(
    "Section and symbol items are selected by index or exact name.",
  );
}
