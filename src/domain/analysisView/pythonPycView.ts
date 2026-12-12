import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { ok } from "../result.js";
import { z } from "zod";
import { pythonPycSchema } from "../python/pythonPyc.js";
import {
  completeDelivery,
  summaryDelivery,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { createReportProjector } from "./analysisViewParent.js";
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

export const pythonPycCompleteDeliveryShape = completeDelivery();
export const pythonPycSummaryDeliveryShape = summaryDelivery(
  pythonPycViewRequestSchema,
);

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

/** Project code-constant references from historical facts, without reopening the pyc. */
export const projectPythonPycView = createReportProjector(
  pythonPycSchema,
  ["summary", "python-pyc"],
  "Python pyc Evidence supports summary and python-pyc views.",
  (
    parent,
    view: SummaryAnalysisView | z.output<typeof pythonPycViewRequestSchema>,
    retainedReport,
  ) => {
    const { code_objects, limitations, ...identity } = retainedReport;
    const summary = { ...identity, limitation_count: limitations.length };
    const shared = {
      ...artifactReportContext(parent, "inspect_python_pyc", retainedReport),
      unknowns: [],
    };
    if (view.kind === "summary")
      return completeSummaryView(shared, view, summary, code_objects.length);
    const fields = filterSet<string>(view.fields);
    const context = { ...shared, kind: view.kind, view, pyc: summary };
    const selected = selectViewPageWithSingleRowFallback(
      code_objects,
      view,
      {
        matches: matchingViewFields([["name", view.names]]),
        project: (row, source_index) =>
          Object.assign(pickSourceOrderedFields(row, fields), { source_index }),
        candidateIndices: filterSet(view.indices),
      },
      context,
      "Python pyc code object",
    );
    return ok({ ...context, ...selected });
  },
);
