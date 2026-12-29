import {
  referenceRangeSize,
  validateReferenceRange,
} from "../domain/native/procedureReferences.js";
import { requireOutputSchema } from "./toolOutputSchemaPrimitives.js";
import { analysisDetailSchema } from "./analysisDetail.js";
import { z } from "zod";
import { jsonRecordSchema } from "../domain/jsonRecord.js";
import { nativeFunctionAnnotationsInputSchema } from "../domain/native/nativeFunctionAnnotations.js";

import { officialOutputSchemas } from "./toolOutputSchemaGroups.js";
import {
  address,
  document,
  examplesFor,
  optionalAddress,
  procedure,
} from "./toolContractHelpers.js";
import type { ToolContract } from "./toolContractTypes.js";
import type { EffectAudit } from "./toolEffects.js";
import {
  toolContractMetadata,
  evidenceEffects,
  providerNetworkEvidenceEffects,
  providerUiNetworkEvidenceEffects,
  toolEffects,
} from "./toolEffects.js";
import {
  nativeDataTypeDefinitionsInputSchema,
  nativeDataTypeInputSchema,
  NATIVE_DATA_TYPE_SELECTOR_RULE,
} from "../domain/native/nativeDataType.js";
import { nativeInstructionInputSchema } from "../domain/native/nativeInstruction.js";
import { nativeIntelHexLoadImageSchema } from "../domain/native/nativeLoadImage.js";
import { functionInstructionInputSchema } from "./functionInstructionContract.js";
import { HOPPER_MEMORY_TOOL_DEFINITIONS } from "./hopperMemoryContracts.js";
import { nativeSearchInput } from "../domain/native/nativeSearch.js";
import {
  byteSignatureFields,
  validateByteSignatureLengths,
} from "../domain/native/byteSignature.js";
import {
  MAX_INSTRUCTION_SEARCH_MATCHES,
  instructionQueryFields,
  validateInstructionSearch,
} from "../domain/native/nativeInstructionSearch.js";
import { decompileAnalysisSchema } from "../domain/analysisView/procedurePseudocodeSchemas.js";

export const decompileAnalysisSelection = decompileAnalysisSchema
  .optional()
  .describe(
    "Select standalone analysis. independent_fresh requires independent_decompile. call_destination requires call_destination_decompile and an exact address.",
  );

export const NATIVE_LOAD_IMAGE_GUIDANCE = `Inspect mappings and entry points. On Linux and macOS, Ghidra checks selected Cortex-M (${nativeIntelHexLoadImageSchema.shape.format.value}) programs. Verification cannot confirm the hardware.`;

const OFFICIAL_CLI_CONTRACTS: ReadonlySet<string> = new Set([
  "annotate_native_function",
  "define_native_data_types",
  "inspect_native_load_image",
  "inspect_native_data_type",
  "inspect_native_instruction",
  "resolve_native_call_targets",
  "list_procedures",
  "procedure_references",
  "xrefs",
  "search_bytes",
  "search_instructions",
  "derive_byte_signature",
  "read_bytes",
  "address_to_file_offset",
]);

const official = <
  Name extends keyof typeof officialOutputSchemas,
  Schema extends z.ZodObject,
>(
  name: Name,
  audit: EffectAudit,
  description: string,
  inputSchema: Schema,
  retainedSummary?: ToolContract["retainedSummary"],
) => {
  const strictInputSchema = inputSchema.strict();
  return {
    name,
    ...toolContractMetadata(name, audit),
    description,
    kind: "official-proxy",
    ...(OFFICIAL_CLI_CONTRACTS.has(name) ? { cli: true as const } : {}),
    availability: "active-target",
    ...(retainedSummary === undefined ? {} : { retainedSummary }),
    inputSchema: strictInputSchema,
    outputSchema: requireOutputSchema(officialOutputSchemas, name),
    examples: examplesFor(name, strictInputSchema),
  } satisfies ToolContract<Name, typeof strictInputSchema>;
};

const procedureDeliveryDescription =
  "With omitted detail, a retaining MCP session with inspect_analysis_view applies the agent result budget. It returns complete Evidence when it fits, otherwise a retained summary or resource_constraint with paging guidance. Other sessions return complete Evidence within the transport limit. Select detail complete for inline Evidence or detail summary for selected facts and a context digest. Use native-observation and native-context views for complete source access.";

export const OFFICIAL_TOOL_CONTRACTS = [
  official(
    "annotate_native_function",
    toolEffects({
      mutatesTarget: true,
      mutatesSession: true,
      launchesProcess: true,
      writesFilesystem: true,
      mayDiscardData: true,
    }),
    "Atomically rename one function, set its prototype and/or change entry comments, verify readback, and return its refreshed complete dossier. signature is a C prototype over types the database holds, e.g. `double f(struct session *s, unsigned mask)`; it makes pseudocode use those parameter and field names. Its function name is a placeholder (rename with name); add missing types with define_native_data_types first. Ghidra resolves interior addresses to function entries; use procedure_address to select the entry explicitly. Edits change analysis metadata, never executable bytes; empty comment text clears it. Invalid edits roll back together. Ghidra checkpoint mode saves on normal close; ephemeral mode discards edits, including in CLI cleanup. Check binary_session for the mode. Windows P0 and providers without this capability are unsupported.",
    nativeFunctionAnnotationsInputSchema,
  ),
  official(
    "define_native_data_types",
    toolEffects({
      mutatesTarget: true,
      mutatesSession: true,
      launchesProcess: true,
      writesFilesystem: true,
    }),
    "Add caller-authored C struct, union, enum and typedef definitions to the analysis database, e.g. declarations `struct session { int id; struct session *next; };`, so annotate_native_function signatures can use them. All are stored or none; a name the database already holds is refused, never replaced. Returns each type's id for inspect_native_data_type, which reports source caller-defined. Changes analysis metadata, never executable bytes; persistence follows annotate_native_function. Windows P0 and providers without this capability are unsupported.",
    nativeDataTypeDefinitionsInputSchema,
  ),
  official(
    "inspect_native_load_image",
    evidenceEffects,
    NATIVE_LOAD_IMAGE_GUIDANCE +
      " On supported hosts Ghidra also checks DOS MZ, selected COM, raw binaries and GameCube DOL. Unsupported verification still returns observations. Inspect digests, relocations and register context without executing or changing the target. Relocation symbols do not prove runtime binding. Omitted detail returns complete Evidence inline when it fits the agent result budget; otherwise a retaining MCP session with inspect_analysis_view returns the retained summary, or resource_constraint with details.reported_limits.agent_budget.next when the summary is withheld. Other sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains complete Evidence for inspect_analysis_view kind native-load-image, collection source_files/mappings/relocations/entry_points/entry_context/checks/sections. Null collections are unrecorded/inapplicable; payload bytes require explicit fields. Overlay and uninitialized coverage remain explicit.",
    z.strictObject({ detail: analysisDetailSchema }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "inspect_native_data_type",
    evidenceEffects,
    `Inspect one recovered or caller-defined type by exact database category path or defined typed data address. ${NATIVE_DATA_TYPE_SELECTOR_RULE} Returns observed size, alignment, packing, fields, bitfields, enum values, and child type identities; source-level authority and flexible-tail semantics remain unknown unless substantiated.`,
    nativeDataTypeInputSchema,
  ),
  official(
    "inspect_native_instruction",
    evidenceEffects,
    "Inspect bytes, mnemonic, operand tokens, flow and typed incoming/outgoing references at one code/data address. Ghidra preserves the query and separately reports a containing listed instruction/data object; unlisted memory is not decoded. References do not establish runtime access, and token-only operands do not establish memory decomposition. Use inspect_native_data_type at a data object's start for layout, without inferring a selected field. Retained references use inspect_analysis_view kind native-instruction-references; null coverage is unavailable or unrecorded.",
    nativeInstructionInputSchema,
  ),
  official(
    "resolve_native_call_targets",
    evidenceEffects,
    "Resolve one call site from typed provider references. A direct result describes the provider's classification. Check the opcode with inspect_native_instruction. Ambiguous targets stay candidates and unresolved computed calls stay unknown. No code execution or graph traversal.",
    nativeInstructionInputSchema,
  ),
  official(
    "search_instructions",
    evidenceEffects,
    "Find analyzed instructions by mnemonic, operand text and decoded immediate value, e.g. every use of the constant 0x5a827999, every cpuid or rdtsc, every svc #0x80, or every mrs that reads TPIDR_EL0. Supplied criteria must all match; at least one of mnemonic, operand and scalar is required. Scope to one procedure or inclusive start/end bounds; otherwise loaded non-overlay memory. Each match has its address, containing function, mnemonic, operands, bytes and the operand and immediate that matched. scalar matches immediate (Scalar) operands only, including memory displacements, not branch or call targets or RIP/PC-relative addresses. Only disassembled instructions are searched and split or loaded constants are not reconstructed, so an empty result is not proof of absence; use search_bytes for encodings. Pages stop at limit matches or the ghidra.instruction_search_max_instructions budget (truncated true); reuse the same query with next_cursor to continue. Ghidra only; other providers report the capability unavailable.",
    z
      .strictObject({
        ...instructionQueryFields,
        procedure: procedure
          .optional()
          .describe(
            "Search only this procedure's body, by name or address; excludes start and end.",
          ),
        start: address.optional().describe("Inclusive start address."),
        end: address.optional().describe("Inclusive end address."),
        limit: z
          .int()
          .min(1)
          .max(MAX_INSTRUCTION_SEARCH_MATCHES)
          .default(100)
          .describe("Maximum matches on this page."),
        cursor: z
          .string()
          .min(1)
          .optional()
          .describe("next_cursor from the same query and scope."),
        document,
      })
      .superRefine(validateInstructionSearch),
  ),
  official(
    "derive_byte_signature",
    evidenceEffects,
    "Build a byte signature that matches only the code at one address, as short as min_length allows, to find that code in another build. Bytes that encode addresses are left open, with the reason; other bytes stay fixed. An ambiguous result lists the competing places. To relocate it, open the other build and pass pattern, and mask unless it is null, to search_bytes: one match is the new address, several are candidates, none means the code changed or moved out of searched memory. Never renames anything. Ghidra only.",
    z
      .object({
        address: address.describe(
          "Address of an analyzed instruction; use a function's entry for the function.",
        ),
        ...byteSignatureFields,
        document,
      })
      .superRefine(validateByteSignatureLengths),
  ),
  official(
    "address_name",
    evidenceEffects,
    "Resolve the primary analyzed name at a code or data address. Headless providers require an explicit address; GUI providers may default to their current cursor. Null means the provider has no primary name at that address.",
    z.object({ document, address: optionalAddress }),
  ),
  official(
    "comment",
    evidenceEffects,
    "Read the regular analysis comment at an explicit address, or the current cursor where supported. Returns null when absent; use set_comment to write one.",
    z.object({ document, address: optionalAddress }),
  ),
  official(
    "current_address",
    evidenceEffects,
    "Return Hopper's current cursor address for the selected document. Use only for interactive navigation state; prefer explicit addresses in reproducible investigations.",
    z.object({ document }),
  ),
  official(
    "current_procedure",
    evidenceEffects,
    "Return the analyzed procedure containing Hopper's current cursor. This uses GUI cursor state and is not a procedure-name lookup.",
    z.object({ document }),
  ),
  official(
    "current_document",
    evidenceEffects,
    "Return the document currently selected by REA's Hopper bridge.",
    z.object({}),
  ),
  official(
    "goto_address",
    toolEffects({ mutatesSession: true, changesUiState: true }),
    "Move Hopper's GUI cursor to a mapped address and return the observed cursor address. Interior coordinates snap to the containing analyzed object's start. Unmapped destinations fail without moving the cursor. This changes navigation state but not analysis data; use explicit-address tools for headless workflows.",
    z.object({ address, document }),
  ),
  official(
    "inline_comment",
    evidenceEffects,
    "Read the inline instruction comment at an explicit address, or the current cursor where supported. Returns null when absent; use set_inline_comment to write one.",
    z.object({ document, address: optionalAddress }),
  ),
  official(
    "list_bookmarks",
    evidenceEffects,
    "List every bookmark in the selected Hopper document as address and name pairs; unnamed bookmarks retain a null name. Use bookmarks as analyst-authored navigation aids; this does not discover code references.",
    z.object({ document }),
  ),
  official(
    "list_documents",
    providerNetworkEvidenceEffects,
    "List provider program or document identities. Hopper may expose several documents; a Ghidra headless session contains exactly its one imported Program.",
    z.object({}),
  ),
  official(
    "list_names",
    providerNetworkEvidenceEffects,
    "List every analyzed memory and external symbol as address/value pairs. Provider metadata distinguishes Ghidra primary, dynamic, external, type, and source facts when available. Select detail summary for counts and retained native-inventory pages; omitted detail is complete within the agent result budget, else the retained summary.",
    z.object({
      document,
      address: optionalAddress,
      detail: analysisDetailSchema,
    }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "list_procedures",
    providerNetworkEvidenceEffects,
    "List every analyzed procedure as address/value pairs after provider analysis. Ghidra metadata distinguishes thunks and external functions; use returned addresses in later function operations. Select detail summary for counts and retained native-inventory pages; omitted detail is complete within the agent result budget, else the retained summary.",
    z.object({ document, detail: analysisDetailSchema }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "list_segments",
    evidenceEffects,
    "List segments or memory blocks using exclusive end addresses. Ghidra reports block permissions, address space, image base, initialization, and overlay facts; Hopper marks unavailable permissions explicitly.",
    z.object({ document }),
  ),
  official(
    "list_strings",
    providerNetworkEvidenceEffects,
    "List every provider-reported string object or candidate, or filter to one address, as address/value pairs with encoding, terminator status, and byte length when available. Hopper reads complete typed objects and retains its original display text as provider_value; long literals may span adjacent unterminated objects. Kuna scans mapped printable sequences of at least five characters, including unterminated fragments; references are not computed. Select detail summary for counts and retained native-inventory pages; omitted detail is complete within the agent result budget, else the retained summary.",
    z.object({
      document,
      address: optionalAddress,
      detail: analysisDetailSchema,
    }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "next_address",
    evidenceEffects,
    "Return the next analyzed object address after an explicit address or current cursor. This is a navigation primitive, not instruction-flow or CFG analysis.",
    z.object({ document, address: optionalAddress }),
  ),
  official(
    "prev_address",
    evidenceEffects,
    "Return the previous analyzed object start before an explicit address or current cursor. This is a navigation primitive and may fail at document boundaries; data objects and instructions remain distinct from control flow.",
    z.object({ document, address: optionalAddress }),
  ),
  official(
    "procedure_address",
    providerNetworkEvidenceEffects,
    `Resolve an unambiguous procedure symbol name or provider-normalized address to its canonical entry address. External address spaces remain explicit. ${procedureDeliveryDescription}`,
    z.object({ procedure, document, detail: analysisDetailSchema }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "procedure_assembly",
    providerUiNetworkEvidenceEffects,
    "Return assembly for one analyzed procedure identified by symbol or hexadecimal address. Use when pseudocode loses calling-convention or instruction-level detail; output is currently returned as one unpaginated string. Ghidra terminal-call assumptions that may cut the analyzed body are reported in Evidence limitations.",
    z.object({ procedure, document }),
  ),
  official(
    "procedure_callees",
    providerNetworkEvidenceEffects,
    `List observed callees by symbol or address. Even a complete list of recorded targets can miss other destinations. Check relationship_coverage.discovery.callees.status in full Evidence when present. Ghidra can include thunk targets and computed candidates. Use analyze_function and typed references for unresolved calls. Ghidra terminal-call assumptions that may cut the analyzed body are reported in Evidence limitations. ${procedureDeliveryDescription}`,
    z.object({ procedure, document, detail: analysisDetailSchema }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "procedure_callers",
    providerNetworkEvidenceEffects,
    `List observed callers by symbol or address. Ghidra includes calls through thunks and may miss computed callers. For a symbol or address outside every procedure, such as an import or its address-table slot, returns the procedures containing its recorded references. A name resolves the same way in find_xrefs_to_name, xrefs and these procedure tools: an exact observed name, or an import by its imported or library-qualified name where the provider reports the library. Results reflect completed static analysis and may omit unresolved indirect references. Ghidra terminal-call assumptions that may cut the analyzed body are reported in Evidence limitations. ${procedureDeliveryDescription}`,
    z.object({ procedure, document, detail: analysisDetailSchema }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "procedure_info",
    evidenceEffects,
    "Return provider metadata for one procedure identified by symbol or address: entrypoint, signature, locals, size, block count, and complete inclusive body ranges when observed. Extents reflect the provider's analyzed body; Ghidra terminal-call assumptions that may cut it are reported in Evidence limitations. Hopper locals preserve observed names and signed stack displacements; source types remain unknown. Body byte count and enclosing span remain distinct; unavailable extent is explicit.",
    z.object({ procedure, document }),
  ),
  official(
    "read_function_instructions",
    providerUiNetworkEvidenceEffects,
    "Return every raw instruction for one analyzed procedure. Instruction text and body extent are provider-specific. Ghidra terminal-call assumptions that may cut the analyzed body are reported in limitations.",
    functionInstructionInputSchema,
  ),
  ...HOPPER_MEMORY_TOOL_DEFINITIONS.map((definition) =>
    official(
      definition.name,
      definition.effects,
      definition.description,
      definition.inputSchema,
      "retainedSummary" in definition ? definition.retainedSummary : undefined,
    ),
  ),
  official(
    "procedure_references",
    evidenceEffects,
    'Return incoming or outgoing reference edges for one procedure. Incoming references also answer a symbol or address outside every procedure, such as an import or its address-table slot: procedure then identifies that address without a body, and each edge keeps its containing source procedure. For a table, structure or string, add size in bytes: {procedure:"0x402000",direction:"incoming",size:256} returns references to any of those bytes with their exact targets (Ghidra only). A name resolves the same way in find_xrefs_to_name, xrefs and these procedure tools: an exact observed name, or an import by its imported or library-qualified name where the provider reports the library. Ghidra preserves detailed reference flags; Hopper preserves native CallReference classifications and exact endpoints. Omitted detail returns complete Evidence inline when it fits the agent result budget. In an MCP session that retains Evidence and offers inspect_analysis_view, a larger result returns a retained summary; if that summary is withheld, follow details.reported_limits.agent_budget.next to page the complete record. Other sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. Select detail summary to retain complete Evidence and page references or unresolved calls using inspect_analysis_view kind native-procedure-references. Page coverage describes retained observations, not complete discovery or proof the target ran.',
    z
      .object({
        procedure,
        direction: z.enum(["incoming", "outgoing"]).default("outgoing"),
        size: referenceRangeSize,
        document,
        detail: analysisDetailSchema,
      })
      .superRefine(validateReferenceRange),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "procedure_pseudo_code",
    providerUiNetworkEvidenceEffects,
    "Decompile one analyzed procedure by symbol or provider-normalized address. Returns provider-specific pseudocode or null, never original source; raw_result.pseudocode_absence distinguishes reported provider-failure from not-in-export, otherwise the cause is unknown. Use procedure_assembly for instruction precision. detail summary retains text for inspect_analysis_view native/pseudocode pages without another decompile. Omitted detail returns complete Evidence inline when it fits the agent result budget. In a retaining MCP session that offers inspect_analysis_view, a larger result returns the retained summary when it fits and can be retained; if that summary is withheld, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the complete record. Other MCP sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. analysis: independent_fresh requests a separate attempt only when binary_session advertises independent_decompile; it may use different analysis context. analysis: call_destination attempts standalone decompilation at an exact incoming direct call to an arm64 Mach-O address outside the procedure inventory when the capability declares call_destination_decompile. The result retains the call site and does not establish a discovered procedure. Ghidra accepts file-offset:0x... or unique file offsets when a 0x selector resolves to no procedure; existing analysis addresses take precedence, and space-qualified addresses avoid that fallback. Its terminal-call assumptions may truncate the analyzed body, as limitations report.",
    z.object({
      procedure,
      document,
      analysis: decompileAnalysisSelection,
      detail: analysisDetailSchema,
    }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "resolve_containing_procedure",
    providerNetworkEvidenceEffects,
    `Resolve an arbitrary address, including an interior instruction or exact external entry, to its provider-analyzed containing procedure. A negative result distinguishes outside segments from not in a procedure and is never guessed from nearby symbols. ${procedureDeliveryDescription}`,
    z.object({ address, document, detail: analysisDetailSchema }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "search_procedures",
    providerNetworkEvidenceEffects,
    "Find analyzed procedures by literal name (default) or regex, including accepted secondary names. Returns deterministic provider-inventory matches under primary names with matched_aliases and available thunk/external metadata. For Ghidra case-insensitive literal searches, raw_result holds Ghidra's candidates only when Unicode filtering removed any; normalized_result holds matches. Select detail summary for counts and retained native-inventory pages; omitted detail is complete within the agent result budget, else the retained summary. Page one procedure's aliases with inspect_analysis_view view {kind:\"native-inventory-aliases\",source_index:0,offset:0,limit:32}. Regex uses Java Pattern in Ghidra and ECMAScript Unicode in Kuna, IDA and Hopper; binary_session and errors report effective limits and recovery.",
    z.object({ ...nativeSearchInput, detail: analysisDetailSchema }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "search_strings",
    providerNetworkEvidenceEffects,
    "Find provider-reported strings by literal text (default) or regex. Complete results cover that inventory, not all artifact text; packed/undefined strings or independently matched fragments may be missing. Ghidra search_bytes finds known encoded bytes without establishing string identity/use; xrefs inspects references at a known address. Kuna scans mapped sequences of at least five characters without references or read_bytes. Hopper preserves decoded typed objects, display text and decoding unknowns. For Ghidra case-insensitive literal searches, raw_result holds candidates only when Unicode filtering removed any; normalized_result holds matches. Select detail summary for counts and retained native-inventory pages; omitted detail is complete within the agent result budget, else the retained summary. Regex uses Java Pattern in Ghidra and ECMAScript Unicode elsewhere; binary_session/errors report limits.",
    z.object({ ...nativeSearchInput, detail: analysisDetailSchema }),
    { evidenceParameters: "omit-detail" },
  ),
  official(
    "set_address_name",
    toolEffects({
      mutatesTarget: true,
      mutatesSession: true,
      mayDiscardData: true,
    }),
    "Assign an analyst name to one mapped hexadecimal address and report whether the native edit succeeded and exact readback matched. Hopper rejects symbol names exceeding 1024 UTF-16 code units before mutation, and rejects names owned by another address; use set_addresses_names to explicitly move or swap labels among selected addresses. This mutates analysis metadata.",
    z.object({ address, name: z.string(), document }),
  ),
  official(
    "set_addresses_names",
    toolEffects({
      mutatesTarget: true,
      mutatesSession: true,
      mayDiscardData: true,
    }),
    "Assign analyst names to multiple mapped addresses in one call and return per-address edit/readback success booleans. Hopper validates mapped destinations, native string representations, its 1024 UTF-16 code-unit symbol-name limit, and unique destinations/names before applying edits; its labels may move or swap only among explicitly selected addresses, and unselected label owners remain unchanged. Ghidra rejects any address whose name another selected address also requests or holds in that namespace; others still apply, with reasons in raw_result.failures. This mutates analysis metadata; verify failures individually.",
    z.object({ names: jsonRecordSchema(z.string()), document }),
  ),
  official(
    "set_bookmark",
    toolEffects({
      mutatesTarget: true,
      mutatesSession: true,
      mayDiscardData: true,
    }),
    "Create or update a bookmark at a mapped hexadecimal address and report readback success. Omit name to preserve an existing name or create an unnamed bookmark; an empty string clears the bookmark name. This mutates navigation metadata; bookmarks are analyst-authored navigation aids, not binary evidence.",
    z.object({ address, name: z.string().optional(), document }),
  ),
  official(
    "set_comment",
    toolEffects({
      mutatesTarget: true,
      mutatesSession: true,
      mayDiscardData: true,
    }),
    "Write a regular analysis comment at a hexadecimal address and return whether readback matched. An empty comment clears it. This mutates the Hopper document; use comments to record evidence IDs or reasoning.",
    z.object({ address, comment: z.string(), document }),
  ),
  official(
    "set_inline_comment",
    toolEffects({
      mutatesTarget: true,
      mutatesSession: true,
      mayDiscardData: true,
    }),
    "Write an inline instruction comment at a hexadecimal address and return whether readback matched. An empty comment clears it; Hopper may flatten newlines, producing false on exact readback. This mutates analysis metadata.",
    z.object({ address, comment: z.string(), document }),
  ),
  official(
    "unset_bookmark",
    toolEffects({
      mutatesTarget: true,
      mutatesSession: true,
      mayDiscardData: true,
    }),
    "Remove the bookmark at a mapped hexadecimal address and return whether it is absent. Hopper also permits removing an existing legacy bookmark outside mapped memory. This mutates navigation metadata and does not alter binary bytes.",
    z.object({ address, document }),
  ),
  official(
    "xrefs",
    providerNetworkEvidenceEffects,
    "Return analyzed references to a code or data address. Hopper may default to its current cursor. A name the provider does not accept as an address resolves as in find_xrefs_to_name. Kuna also accepts names in its own inventory, including data names; an unlisted name may still exist in the target. Use to connect strings, globals, selectors, and functions; bare addresses are untyped and indirect references may be incomplete. Omitted detail returns complete Evidence inline when it fits the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary when it fits and can be retained; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. Other MCP sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains complete Evidence and returns its summary; page addresses with inspect_analysis_view kind native-observation and use native-context for source caveats. Use inspect_native_instruction at the target address for typed incoming references where supported.",
    z.object({
      document,
      address: optionalAddress,
      detail: analysisDetailSchema,
    }),
    { evidenceParameters: "omit-detail" },
  ),
] as const satisfies readonly ToolContract[];

export type OfficialToolName = (typeof OFFICIAL_TOOL_CONTRACTS)[number]["name"];
