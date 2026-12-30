import { z } from "zod";

import { partitionPoint } from "../../kernel/partitionPoint.js";
import { evmInstructionsSchema } from "../evm/evmInstructions.js";
import { ok } from "../result.js";
import { completeSummaryView } from "./analysisViewBase.js";
import {
  artifactReportContext,
  selectedViewPage,
} from "./analysisViewCoverage.js";
import { createReportProjector } from "./analysisViewParent.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import {
  itemsPageOwner,
  selectByteBoundedViewRowsWithSingleRowFallback,
} from "./byteBoundedViewRows.js";

export const evmInstructionsViewRequestSchema = z.strictObject({
  kind: z.literal("evm-instructions"),
  collection: z.enum(["instructions", "blocks"]),
  start_pc: z
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Skip rows that begin before this byte position; offset counts from the first remaining row",
    ),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(1024).default(64),
});

export const evmInstructionsViewItemsSchema = z.union([
  evmInstructionsSchema.shape.instructions,
  evmInstructionsSchema.shape.blocks,
]);

export const evmInstructionsSummarySchema = evmInstructionsSchema.omit({
  instructions: true,
  blocks: true,
  limitations: true,
});

export const projectEvmInstructionsView = createReportProjector(
  evmInstructionsSchema,
  ["summary", "evm-instructions"],
  "EVM instruction Evidence supports summary and evm-instructions views.",
  (
    parent,
    view:
      | SummaryAnalysisView
      | z.output<typeof evmInstructionsViewRequestSchema>,
    report,
  ) => {
    const {
      instructions,
      blocks,
      limitations: _limitations,
      ...facts
    } = report;
    const shared = {
      ...artifactReportContext(parent, "inspect_evm_instructions", report),
      unknowns: [
        "Block reachability, unresolved jump targets and the fork the contract runs under are not established.",
      ],
    };
    if (view.kind === "summary")
      return completeSummaryView(shared, view, facts, instructions.length);

    const envelope = { ...shared, kind: view.kind, view, evm: facts };
    const page = <Row>(rows: readonly Row[], pcOf: (row: Row) => number) => {
      const start = partitionPoint(
        rows.length,
        (index) => pcOf(rows[index]!) < view.start_pc,
      );
      const selected = selectByteBoundedViewRowsWithSingleRowFallback(
        rows,
        { offset: start + view.offset, limit: view.limit },
        { matches: undefined, project: (row: Row) => row },
        itemsPageOwner(
          envelope.parent_evidence_id,
          `EVM ${view.collection}`,
          envelope,
        ),
      );
      return ok({
        ...envelope,
        ...selectedViewPage(view.offset, {
          rows: selected.rows,
          total: rows.length - start,
        }),
      });
    };
    return view.collection === "instructions"
      ? page(instructions, ({ pc }) => pc)
      : page(blocks, ({ start_pc }) => start_pc);
  },
);
