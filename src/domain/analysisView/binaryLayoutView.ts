import type { JsonValue } from "../jsonValue.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { appendToMapList } from "../appendToMapList.js";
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
  boundedViewLimitations,
  boundedViewMessages,
  completeWithinViewCoverage as completeCoverage,
  pageViewCoverage as pageCoverage,
} from "./analysisViewCoverage.js";

type LayoutName = BinaryLayout["sections"][number]["name"];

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
  readonly object[],
  ReadonlyMap<string, readonly number[]>
>();

const layoutNameIndex = <Row extends { readonly name: LayoutName }>(
  rows: readonly Row[],
): ReadonlyMap<string, readonly number[]> | undefined => {
  if (!isImmutableJsonSnapshot(rows)) return undefined;
  let index = layoutNameIndexes.get(rows);
  if (index === undefined) {
    const built = new Map<string, number[]>();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.name.unknown_reason !== null || row.name.bytes_base64 === null)
        continue;
      appendToMapList(built, row.name.bytes_base64, i);
    }
    index = built;
    layoutNameIndexes.set(rows, index);
  }
  return index;
};

const namedRowIndices = (
  rows: readonly { readonly name: LayoutName }[],
  name: string,
): readonly number[] => {
  const bytes = Buffer.from(name, "utf8");
  // Display text may replace malformed source bytes or use provider formatting.
  if (bytes.toString("utf8") !== name) return [];
  const encoded = bytes.toString("base64");
  const indexed = layoutNameIndex(rows);
  if (indexed !== undefined) return indexed.get(encoded) ?? [];
  const matches: number[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.name.unknown_reason === null && row.name.bytes_base64 === encoded)
      matches.push(index);
  }
  return matches;
};

const selectNamed = <Row extends { readonly name: LayoutName }>(
  collection: "sections" | "symbols",
  rows: readonly Row[],
  name: string,
): Result<Row, AnalysisError> => {
  const matches = namedRowIndices(rows, name);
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
};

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
  ...viewParentIdentity(parent, "inspect_binary_layout"),
  artifact: {
    path: layout.artifact.path,
    sha256: layout.artifact.sha256,
  },
  limitations: boundedViewLimitations(parent, layout.limitations),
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

/** Project one layout view without re-running the decoder. */
export const projectBinaryLayoutView = (
  parent: AnalysisViewParent,
  layout: BinaryLayout,
  view: AdmittedView,
) => {
  const shared = parentFields(parent, layout);
  if (view.kind === "native")
    return invalidAnalysisView(
      "Native views require analyze_function Evidence.",
    );
  if (view.kind === "inventory")
    return invalidAnalysisView("Inventory views require artifact Evidence.");
  if (view.kind === "wasm")
    return invalidAnalysisView(
      "WASM views require inspect_wasm_artifact Evidence.",
    );
  if (view.kind === "evm")
    return invalidAnalysisView(
      "EVM views require inspect_evm_interface Evidence.",
    );
  if (view.kind === "summary") {
    assertOwnedView<SummaryAnalysisView>(view, "summary");
    return ok({
      kind: "summary" as const,
      view,
      summary: layoutSummary(layout),
      coverage: completeCoverage(
        layout.sections.length +
          layout.segments.length +
          layout.symbols.length +
          layout.relocations.length,
      ),
      ...shared,
    });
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
  // The validated layout root carries the sealing proof for its collections.
  // Register only the collection used by an exact-name lookup.
  if (view.kind === "item" && "name" in view.selector)
    immutableJsonSnapshotMember(layout, view.collection);
  const rows = layout[view.collection];
  if (view.kind === "item") {
    const selected = selectLayoutItem(view.collection, rows, view.selector);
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
  const selected = selectByteBoundedViewRows<Row, Row>(
    rows,
    view,
    { matches: undefined, project: (row) => row },
    {
      parentEvidenceId: parent.evidenceId,
      envelope: {
        ...base,
        items: [],
        coverage: PLACEHOLDER_COVERAGE,
      } as unknown as JsonValue,
      facet: `binary layout ${view.collection}`,
    },
  );
  if (!selected.ok) return selected;
  const { rows: items, total } = selected.value;
  return ok({
    ...base,
    items,
    coverage: pageCoverage(view.offset, items.length, total),
  });
};

const selectLayoutItem = (
  collection: "sections" | "symbols",
  rows: ReadonlyArray<BinaryLayout["sections" | "symbols"][number]>,
  selector: ItemAnalysisView["selector"],
) => {
  if ("index" in selector)
    return selectIndexed(collection, rows, selector.index);
  if ("name" in selector) return selectNamed(collection, rows, selector.name);
  return invalidAnalysisView(
    "Section and symbol items are selected by index or exact name.",
  );
};
