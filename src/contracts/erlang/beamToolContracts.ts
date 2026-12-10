import {
  inspectErlangBeamInputSchema,
  erlangBeamSchema,
} from "../../domain/erlang/beam.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";
import { analysisDetailOutputSchemaOf } from "../analysisDetail.js";
import { z } from "zod";
import {
  erlangBeamSummaryViewResultSchema,
  erlangBeamTableViewResultSchema,
} from "../../domain/analysisView/summarySchemas/erlangBeamSummarySchemas.js";
import {
  erlangBeamCompleteDeliveryShape,
  erlangBeamSummaryDeliveryShape,
} from "../../domain/analysisView/erlangBeamView.js";
import { presentRootDiscriminator } from "../../domain/schemaAnnotations.js";

/** Delivery selection does not change provider inputs or complete Evidence identity. */
export const inspectErlangBeamRequestSchema = presentRootDiscriminator(
  z.discriminatedUnion("detail", [
    inspectErlangBeamInputSchema.extend(erlangBeamCompleteDeliveryShape),
    inspectErlangBeamInputSchema.extend(erlangBeamSummaryDeliveryShape),
  ]),
  "detail",
);

/** Static BEAM inspection is independent of active native-analysis providers. */
export const ERLANG_BEAM_TOOL_CONTRACTS = [
  {
    name: "inspect_erlang_beam",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_erlang_beam", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Inspect an Erlang BEAM IFF file without executing bytecode or requiring Erlang. Returns chunk byte ranges/digests, atoms, exports/locals/imports/lambdas and Code header. Omitted detail returns full Evidence within the agent result budget, else the retained summary; detail summary retains it, and an optional beam view selects collection rows in the first call. Reuse inspect_analysis_view kind beam for atoms/exports/locals/imports/lambdas/chunks, exact names/indices/fields and paging. source_index scopes rows to parent/collection, preserving every arity; original atom/lambda indices remain distinct. Missing tables/counts stay null; older Evidence omits locals. Runtime absence is unknown. Malformed/truncated input or exhausted budgets fail without partial success.",
    inputSchema: inspectErlangBeamRequestSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      erlangBeamSchema,
      z.union([
        erlangBeamSummaryViewResultSchema,
        erlangBeamTableViewResultSchema,
      ]),
    ),
    examples: [
      {
        title:
          "Return selected local functions and retain the complete BEAM report",
        input: {
          path: "/artifacts/app.beam",
          detail: "summary",
          view: {
            kind: "beam",
            collection: "locals",
            names: ["helper"],
            fields: ["function_index", "function", "arity", "label"],
          },
        },
      },
      {
        title: "Inspect the complete BEAM structure",
        input: { path: "/artifacts/app.beam" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
