import { rustBinarySchema } from "../../domain/rust/rustBinary.js";
import { inspectRustBinaryRequestSchema } from "../../domain/rust/rustBinaryQuery.js";
import { z } from "zod";
import {
  rustBinaryPageViewResultSchema,
  rustBinarySummaryViewResultSchema,
} from "../../domain/analysisView/summarySchemas/rustBinarySummarySchemas.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, evidenceEffects } from "../toolEffects.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";

/** Static Rust dependency metadata is independent of active native-analysis providers. */
export const RUST_TOOL_CONTRACTS = [
  {
    name: "inspect_rust_binary",
    availability: "standalone",
    cli: true,
    ...toolContractMetadata("inspect_rust_binary", evidenceEffects),
    kind: "artifact-provider",
    description:
      "Read the embedded cargo-auditable crate dependencies of a local ELF, PE, selected Mach-O slice or WebAssembly core module without running it or requiring Rust. Returns artifact identity, source ranges, ordered packages and dependency edges. Missing metadata does not prove no dependencies; a rustc commit from an observed source path is inferred. Optional include_inferred_crates also recovers Cargo source-path fingerprints and rustc banners from read-only data, ELF .comment and WebAssembly data. Omitted detail returns the report within the agent result budget, else the retained summary; detail summary retains it for inspect_analysis_view kind rust, collections packages/edges/inferred_crates, or kind cyclonedx for one CycloneDX 1.6 document, via parent_evidence_id. Optional view selects a page in this call and cannot accompany explicit complete detail; an inferred_crates page requires include_inferred_crates. Original row indices and every matching version survive selection; select dependencies explicitly for package dependency vectors. Runtime dependencies remain unknown; malformed or oversized inputs fail rather than return partial success.",
    inputSchema: inspectRustBinaryRequestSchema,
    outputSchema: evidenceResultOf(
      z.union([
        rustBinarySchema,
        rustBinarySummaryViewResultSchema,
        rustBinaryPageViewResultSchema,
      ]),
    ),
    examples: [
      {
        title: "Inspect an embedded Rust dependency list",
        input: { path: "/artifacts/application" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
