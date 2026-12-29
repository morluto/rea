import { requireOutputSchema } from "./toolOutputSchemaPrimitives.js";
import { analysisDetailSchema } from "./analysisDetail.js";
import { z } from "zod";

import {
  enhancedInputSchemas,
  OBJC_CLASS_PATTERN_GUIDANCE,
} from "./enhancedInputs.js";
import { enhancedOutputSchemas } from "./toolOutputSchemaGroups.js";
import { examplesFor } from "./toolContractHelpers.js";
import type { ToolContract } from "./toolContractTypes.js";
import type { EffectAudit } from "./toolEffects.js";
import {
  toolContractMetadata,
  evidenceEffects,
  providerEffects,
  providerNetworkEvidenceEffects,
  providerRemoteEffects,
  providerUiNetworkEvidenceEffects,
  toolEffects,
} from "./toolEffects.js";
import { FUNCTION_WORKFLOW_TOOL_CONTRACTS } from "./functionWorkflowToolContracts.js";

const ENHANCED_CLI_CONTRACTS: ReadonlySet<string> = new Set([
  "inspect_native_dispatch_metadata",
  "decompile_all",
  "trace_native_ui_action",
  "trace_native_values",
]);

const enhanced = <
  Name extends keyof typeof enhancedOutputSchemas,
  Schema extends z.ZodObject,
>(
  name: Name,
  audit: EffectAudit,
  description: string,
  inputSchema: Schema,
) =>
  ({
    name,
    ...toolContractMetadata(name, audit),
    description,
    kind: "enhanced",
    ...(ENHANCED_CLI_CONTRACTS.has(name) ? { cli: true as const } : {}),
    availability: "active-target",
    inputSchema,
    outputSchema: requireOutputSchema(enhancedOutputSchemas, name),
    examples: examplesFor(name, inputSchema),
  }) satisfies ToolContract<Name, Schema>;

export const ENHANCED_TOOL_CONTRACTS = [
  enhanced(
    "inspect_native_dispatch_metadata",
    providerNetworkEvidenceEffects,
    "Read Objective-C and Swift dispatch metadata from the selected Mach-O slice when the native reader is available, including optional exact Objective-C import-pointer binding facts. When the native reader is unavailable, inspect Objective-C and Swift symbols from the selected provider's name inventory. Returns decoded names up to max_records, provider/profile identity, target digest when available, facet coverage and per-record Evidence. Symbol observations do not establish runtime layouts, conformances or witness/class tables. max_input_bytes bounds the whole-file Mach-O read; unresolved bindings remain partial or unsupported.",
    enhancedInputSchemas.inspect_native_dispatch_metadata,
  ),
  enhanced(
    "get_objc_classes",
    providerNetworkEvidenceEffects,
    `Find Objective-C class labels and classes decoded from the selected Mach-O image's own class list, including Swift @objc classes without labels. ${OBJC_CLASS_PATTERN_GUIDANCE} Decoded classes join classes only when the provider proves it preserves the image's declared addresses. Otherwise file_declared_classes reports file addresses that cannot be used as program addresses. Partial or unknown class_list_coverage cannot establish absence. Raise max_input_bytes for a larger class-list read budget. Labels stay separate unless exact pointer-fixup Evidence from the selected image proves the same imported class binding, including library, ordinal, weak status and addend. Missing binding proof remains unknown, partial or unsupported.`,
    enhancedInputSchemas.get_objc_classes,
  ),
  enhanced(
    "get_objc_protocols",
    providerNetworkEvidenceEffects,
    "Discover and deduplicate Objective-C and Swift protocol labels.",
    enhancedInputSchemas.get_objc_protocols,
  ),
  enhanced(
    "batch_decompile",
    providerUiNetworkEvidenceEffects,
    "Decompile an explicit list of procedure symbols/addresses in input order, with one provider read active per batch. Returns per-item pseudocode, unavailable or error outcomes and aggregate counts; input selectors and observed canonical procedure identities remain separate. Null pseudocode is unavailable, without an inferred capability or retry reason; failed counts include unavailable items. Omitted detail returns complete Evidence inline when it fits the agent result budget. A retaining MCP session that offers inspect_analysis_view returns the retained summary when the batch is over budget; if the summary is withheld, follow details.reported_limits.agent_budget.next to page the complete record. Other MCP sessions return complete Evidence within the transport limit, and detail complete requests full inline Evidence. Select detail summary to retain the batch and return its summary for inspect_analysis_view item/body pages. Per-function limits do not bound the whole batch.",
    enhancedInputSchemas.batch_decompile.extend({
      detail: analysisDetailSchema,
    }),
  ),
  enhanced(
    "decompile_all",
    providerEffects(
      toolEffects({
        mutatesSession: true,
        writesFilesystem: true,
        idempotent: false,
      }),
      { ...providerRemoteEffects, changesUiState: true },
    ),
    "Export pseudocode for all or selected analyzed functions to a directory; returns a manifest/index, with bodies kept in files. Function files use resume-stable .c naming that does not establish C syntax; headers and index records retain provider-reported pseudocode language, representation, and source when established. Existing output requires resume with matching target, provider, profile and layout; verified files are skipped and conflicts preserved. External functions produce no file. Item failures do not stop others; cancellation keeps written files. retry_failed: independent_fresh retries only provider-reported function failures when supported, retaining each attempt and its limitations; independent attempts may use different analysis context. layout dwarf falls back to address filenames when compilation-unit paths are unavailable. Select limit/resume to fit the whole client deadline; per-function limits do not bound the export.",
    enhancedInputSchemas.decompile_all,
  ),
  enhanced(
    "get_call_graph",
    providerEffects(evidenceEffects, providerRemoteEffects),
    "Traverse the provider-observed caller or callee graph from one symbol/address, returning canonical-address nodes with per-node outcomes. Use trace_call_path for a shortest path to a goal, or build_call_path to compose existing function dossiers without provider reads. Indirect calls may be unresolved; this is not a whole-program CFG. detail summary retains the complete graph for native-observation pages and native-context caveats. Omitted detail follows the agent result budget when the retaining session offers inspect_analysis_view: the complete graph is returned inline when it fits, otherwise a retained summary; if the summary is withheld, follow details.reported_limits.agent_budget.next. detail complete requests full inline delivery, and other sessions return complete Evidence within the transport limit.",
    enhancedInputSchemas.get_call_graph.extend({
      detail: analysisDetailSchema,
    }),
  ),
  enhanced(
    "analyze_swift_types",
    providerEffects(evidenceEffects, providerRemoteEffects),
    'Classify analyzed Swift procedure names into classes, structs, enums, protocols and extensions using manglings or same-address symbol aliases. Counts deduplicate procedure names. Results retain provider names, mangled_names and unresolved classifications. The pattern matches a case-sensitive literal in the observed names or aliases. The category filter preserves matching unclassified rows. Where the session has a Mach-O byte reader, inspect_native_dispatch_metadata can report decoded Swift type declarations with separate coverage. Example: {category: "structs", pattern: "Pair"}.',
    enhancedInputSchemas.analyze_swift_types,
  ),
  enhanced(
    "find_xrefs_to_name",
    providerNetworkEvidenceEffects,
    "Find references to an analyzed symbol name: resolves an exact observed name, then an import by its imported or library-qualified name (resolved_name reports the provider's spelling), then the provider's procedure lookup, and returns the address and referencing addresses. A library-qualified name the provider reports without its library stays unresolved with candidates. name_not_found means lookup is unresolved, not that a reference search found none or the target lacks the symbol. Use limit and offset to page observed addresses in provider order. A provider cap or unknown completeness leaves total_xrefs unknown. Use inspect_native_instruction for typed incoming references where supported. Kuna lacks a general name inventory, so names resolve through its procedure lookup.",
    enhancedInputSchemas.find_xrefs_to_name,
  ),
  enhanced(
    "binary_overview",
    providerEffects(evidenceEffects, providerRemoteEffects),
    "Summarize the bound document, complete provider-inventory procedure/string row counts, and segments when supported. Counts do not establish discovery of every function/string and are not comparable across providers. Omitted segments mean unavailable coverage. image_base is returned only when observed segments agree. Use search_procedures, list_procedures or analyze_function directly when the procedure is already known.",
    enhancedInputSchemas.binary_overview,
  ),
  ...FUNCTION_WORKFLOW_TOOL_CONTRACTS,
  enhanced(
    "trace_feature",
    providerEffects(
      toolEffects({ mutatesSession: true, idempotent: false }),
      providerRemoteEffects,
    ),
    "Search procedure/string inventories for the complete literal query, then query xrefs at matched start addresses. Mach-O code that uses the text through an Objective-C string literal is included and marked via. With Ghidra, code that points into a matched string is included, with via.byte_offset, when the text from that byte on still contains the query. Empty results or truncated: false never establish no references. Containment refusals preserve an unavailable owner, and reference kinds remain unknown. For typed incoming procedure references use procedure_references, comparing target addresses for exact-entry matches. Omitted detail returns complete Evidence inline when it fits the agent result budget. In an MCP session that retains Evidence and offers inspect_analysis_view, a larger result returns a retained summary; if that summary is withheld, follow details.reported_limits.agent_budget.next to page the complete record. Other sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. Select detail summary to retain matches/references/unknowns for inspect_analysis_view kind native-feature-trace.",
    enhancedInputSchemas.trace_feature.extend({
      detail: analysisDetailSchema,
    }),
  ),
  enhanced(
    "trace_call_path",
    providerEffects(
      toolEffects({ mutatesSession: true, idempotent: false }),
      providerRemoteEffects,
    ),
    "Resolve start and an optional goal or nonempty goals array, then trace provider-reported callers or callees. Supply goal or goals, not both. A single goal stops when reached; goals share a search of the provider-observed graph within optional max_depth and max_nodes limits, with a shortest path and status per goal. Missing goals remain unknown when reads or discovery are incomplete. search_scope reports discovery and the observed single-goal result. Backward roots have complete, empty caller reads. Unresolved indirect calls remain unknown.",
    enhancedInputSchemas.trace_call_path,
  ),
  enhanced(
    "trace_native_ui_action",
    providerNetworkEvidenceEffects,
    "Trace one unique compiled UI action, object ID, native symbol or exact function address through authored connections, encoded or symbolized Objective-C handlers, and bounded static call references. Typed direct and resolved indirect calls, ambiguous candidates, inferred untyped provider callees, and targetless sites remain distinct. Runtime reachability is unknown; use trace_native_values for recovered value dependencies.",
    enhancedInputSchemas.trace_native_ui_action,
  ),
  enhanced(
    "trace_native_values",
    providerUiNetworkEvidenceEffects,
    "Trace static value dependencies across resolved calls from one native procedure: high-p-code def-use, constants, operators, memory/branch operations and derived argument/return bindings. Alias effects, missing bindings, persistent state and RNG roles remain unknown. Caller-selected budgets bound traversal and retained facts; nodes are paged. A Ghidra per-function timeout does not bound the traversal: allow startup and every attempted function, or reduce max_functions.",
    enhancedInputSchemas.trace_native_values,
  ),
] as const satisfies readonly ToolContract[];
