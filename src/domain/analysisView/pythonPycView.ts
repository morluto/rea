import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { z } from "zod";
import { pythonPycSchema } from "../python/pythonPyc.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { artifactReportContext } from "./analysisViewCoverage.js";
import {
  filterSet,
  matchingViewFields,
  pickSourceOrderedFields,
} from "./selectViewRows.js";

const code = pythonPycSchema.shape.code_objects.element;

/** Names match retained display strings; every matching source index survives. */
export const pythonPycViewRequestSchema = z.strictObject({
  kind: z.literal("python-pyc"),
  collection: z.literal("code_objects"),
  names: z.array(z.string()).optional(),
  indices: z.array(z.int().nonnegative()).optional(),
  fields: z.array(code.keyof()).optional(),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const pythonPycCompleteDeliveryShape = {
  detail: z.literal("complete").optional().default("complete"),
  view: z.never().exactOptional(),
};
export const pythonPycSummaryDeliveryShape = {
  detail: z.literal("summary"),
  view: pythonPycViewRequestSchema.exactOptional(),
};

export const pythonPycViewItemsSchema = z.array(
  code.partial().extend({ source_index: z.int().nonnegative() }),
);

/** Source coverage and constructor/header qualifications stay separate from paging. */
export const pythonPycSummarySchema = z.strictObject({
  artifact: pythonPycSchema.shape.artifact,
  header: pythonPycSchema.shape.header,
  coverage: pythonPycSchema.shape.coverage,
  limitation_count: z.int().nonnegative(),
});

const readReport = createAnalysisViewResultReader(pythonPycSchema);

/** Project code-constant references from historical facts, without reopening the pyc. */
export const projectPythonPycView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof pythonPycViewRequestSchema>
  >(admitted, "summary", "python-pyc");
  if (view === undefined)
    return invalidAnalysisView(
      "Python pyc Evidence supports summary and python-pyc views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const { code_objects, limitations, ...identity } = parsed.value;
  const summary = { ...identity, limitation_count: limitations.length };
  const shared = {
    ...artifactReportContext(parent, "inspect_python_pyc", parsed.value),
    unknowns: [],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, summary, code_objects.length);
  const fields = filterSet<string>(view.fields);
  const details = { pyc: summary };
  const selected = selectByteBoundedViewRows(
    code_objects,
    view,
    {
      matches: matchingViewFields([["name", view.names]]),
      project: (row, source_index) => ({
        ...(fields === undefined ? row : pickSourceOrderedFields(row, fields)),
        source_index,
      }),
      candidateIndices: filterSet(view.indices),
    },
    byteBoundedItemsPageOwner(parent.evidenceId, "Python pyc code object", {
      ...shared,
      kind: view.kind,
      view,
      ...details,
    }),
  );
  return selected.ok
    ? selectedReportView(shared, view, details, selected.value)
    : selected;
};
