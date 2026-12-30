import { perfDataSchema } from "../domain/perfData/perfData.js";
import { inspectPerfDataInputSchema } from "../domain/perfData/perfDataQuery.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";
import { evidenceEffects, toolContractMetadata } from "./toolEffects.js";
import type { ToolContract } from "./toolContractTypes.js";

export const PERF_DATA_TOOL_CONTRACTS = [
  {
    name: "inspect_perf_data",
    cli: true,
    ...toolContractMetadata("inspect_perf_data", evidenceEffects),
    kind: "application",
    description:
      "Inventory one local Linux perf.data recording offline in either byte order. Reports section extents, event attributes and identifiers, framed record and sample counts, raw sample time bounds when layouts agree, and separate lost record and lost sample totals. Check source_coverage and diagnostics before using partial counts. Sampling does not establish exact CPU time or execution counts. No callchain, address, build ID or symbol resolution. Reads only the selected file without running perf or the target. Limits are 64 MiB and 20000 events. max_identifiers retains 200000 IDs by default, up to 400000.",
    inputSchema: inspectPerfDataInputSchema,
    outputSchema: evidenceResultOf(perfDataSchema),
    examples: [
      {
        title: "Read a supplied perf recording without a Linux host",
        input: { path: "/artifacts/perf.data" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
