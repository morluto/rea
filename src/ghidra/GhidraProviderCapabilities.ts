import { GHIDRA_PROVIDER_IDENTITY } from "./GhidraProviderMetadata.js";
import type { CapabilityDescriptor } from "../ports/AnalysisProvider.js";
import {
  inspectWindowsNativeReadiness,
  type WindowsNativeReadiness,
} from "../process/WindowsAuthority.js";
import { GHIDRA_FUNCTION_OPERATIONS } from "./GhidraFunctionOperations.js";
import { GHIDRA_INVENTORY_OPERATIONS } from "./GhidraInventoryOperations.js";
import { GHIDRA_MUTATING_OPERATIONS } from "./GhidraSessionValues.js";
import {
  DEFAULT_GHIDRA_CANCEL_GRACE_MS,
  GHIDRA_CANCEL_GRACE_SETTING,
  type GhidraCancelGrace,
} from "../config/ghidraCancelGrace.js";
import { ghidraLoadImageVerificationNote } from "./GhidraVerifiedLoadImageFormats.js";
import type { GhidraTransportKind } from "./GhidraTransport.js";
import {
  EXISTING_PROJECT_WINDOWS_REMEDIATION,
  EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
} from "./GhidraAdmission.js";

export {
  EXISTING_PROJECT_WINDOWS_REMEDIATION,
  EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
};

/** Target architectures admitted by the Windows P0 native PE boundary. */
export const WINDOWS_P0_NATIVE_PE_ARCHITECTURES: readonly string[] =
  Object.freeze(["x86", "x86_64", "arm", "arm64"]);

/** Provider observations, including internal aggregates consumed by workflows. */
const providerOperations = Object.freeze([
  ...GHIDRA_INVENTORY_OPERATIONS,
  ...GHIDRA_FUNCTION_OPERATIONS,
]);

/** Health limitations shared by every Ghidra-backed capability. */
const checkpointDisabledLimitation =
  "Ghidra Program checkpoint mode is disabled: closing discards metadata edits; original executable bytes are unchanged. For stock ELF/PE/Mach-O on Linux/macOS, set REA_GHIDRA_CHECKPOINT_DIR to a private absolute directory before starting REA (restart MCP after changing its startup environment).";
const loopbackCheckpointLimitation =
  "Ghidra checkpoints require the Unix socket bridge and cannot be used with authenticated loopback.";

/**
 * The grace one session applies; without a session, the control and its
 * default, since a launch value is only read when a session is created.
 */
const cancelGraceClause = (cancelGrace: GhidraCancelGrace | undefined) =>
  cancelGrace === undefined
    ? `within the cancel grace, as a decompilation does (${GHIDRA_CANCEL_GRACE_SETTING}, default ${String(DEFAULT_GHIDRA_CANCEL_GRACE_MS)} ms; a session's limitations state the value it applies)`
    : `within ${String(cancelGrace.graceMs)} ms, as a decompilation does (${GHIDRA_CANCEL_GRACE_SETTING}, ${cancelGrace.source === "setting" ? "set at launch" : "default"})`;

/** Health limitations shared by every fresh-import Ghidra capability. */
const healthLimitations = (
  cancelGrace: GhidraCancelGrace | undefined,
): readonly string[] => [
  "The session serves operations only after Ghidra reports default auto-analysis complete; incomplete analysis does not expose partial results.",
  checkpointDisabledLimitation,
  `Cancelling an active Ghidra read request stops only that request when Ghidra answers it ${cancelGraceClause(cancelGrace)}. Cancelling an active edit (${[...GHIDRA_MUTATING_OPERATIONS].join(", ")}), or a read Ghidra does not answer in time, terminates the ephemeral database and discards session annotations; the selected target remains open and the next provider query imports the original artifact again.`,
];

/** Additional limitations applied to the experimental Windows x64 P0 boundary. */
export const windowsP0Limitations = Object.freeze([
  "Windows Ghidra P0 accepts native x86, x86-64, ARMNT (Thumb-2) and ARM64 PE applications and DLLs, DOS MZ images, and explicitly selected raw 6502 images; managed, hostile, sensitive, and mutable-path targets are unsupported.",
  "The Windows bridge uses authenticated IPv4 loopback because Node path-based IPC does not expose Java AF_UNIX sockets; the endpoint file contains no bearer token.",
  "Windows sessions require the matching packaged Windows x64 native addon, local NTFS/ReFS targets and runtimes, and Windows 10 or later. Native handles enforce path admission, private DACLs, and Job Object ownership automatically.",
]);

export type GhidraSessionSource =
  | "fresh-import"
  | "existing-project"
  | "owned-checkpoint";

/**
 * Existing databases have their own unknown analysis history; reopening does
 * not complete it. `cancelGrace` is the grace a session applies; capability
 * descriptors, which no session owns, omit it.
 */
export const ghidraHealthLimitations = (
  source: GhidraSessionSource = "fresh-import",
  transport: GhidraTransportKind = "unix-socket",
  cancelGrace?: GhidraCancelGrace,
): readonly string[] =>
  source === "existing-project"
    ? [
        "This session opens a caller-selected existing Ghidra project through a private copy, without import, auto-analysis or repair scripts. Original analysis completeness and settings are unknown.",
        "The original project is never opened by Ghidra or modified. The private copy is read-only to bridge operations and deleted on close; original executable bytes are never written.",
        "The analysis profile records the selected project content fingerprint and program name. The imported program SHA-256 must match the admitted target; the project may contain caller annotations or earlier edits, which are not fresh REA discoveries.",
      ]
    : source === "owned-checkpoint"
      ? [
          "Ghidra Program checkpoint mode is enabled (REA_GHIDRA_CHECKPOINT_DIR). Opening the same target/profile automatically restores saved analysis, names, comments and types; no separate save or restore tool is needed. Restored analysis is retained state, not a fresh discovery.",
          "REA saves initial completed analysis and metadata changes on normal close (close_binary in MCP). A failed save retains the live session for close retry. Sessions can share a target; a save is refused when another session saved first, and its edits must be reapplied after reopening. Cancellation or process failure can lose changes after the last successful save; unfinished initial auto-analysis is not resumable.",
          "The live project is a temporary working copy. Checkpoints persist in REA_GHIDRA_CHECKPOINT_DIR; source executables and caller-selected source projects are not modified.",
        ]
      : transport === "authenticated-loopback-tcp"
        ? healthLimitations(cancelGrace).map((limitation) =>
            limitation === checkpointDisabledLimitation
              ? loopbackCheckpointLimitation
              : limitation,
          )
        : healthLimitations(cancelGrace);

/** Reason mutation stays unavailable when a POSIX host opts into loopback. */
export const LOOPBACK_TRANSPORT_MUTATION_REASON =
  "The authenticated loopback bridge transport does not admit database mutation; unset REA_GHIDRA_BRIDGE_TRANSPORT to use the Unix socket transport.";

/** Reason a configured analysis extension stays unloaded under loopback. */
export const LOOPBACK_TRANSPORT_EXTENSION_REASON =
  "A configured analysis extension (for example NativeAOT metadata recovery) loads executable code into the Ghidra process and is not served over the authenticated loopback bridge transport; it is withheld while every other operation keeps its session. Unset REA_GHIDRA_BRIDGE_TRANSPORT to use the Unix socket transport.";

/** Additional limitations applied when REA_GHIDRA_BRIDGE_TRANSPORT selects loopback on a POSIX host. */
export const loopbackTransportLimitations = Object.freeze([
  "REA_GHIDRA_BRIDGE_TRANSPORT selects authenticated IPv4 loopback instead of the current-user Unix socket. Any local process can reach the listener but cannot authenticate without the per-session token; the endpoint file contains no bearer token.",
  `Database mutation (${[...GHIDRA_MUTATING_OPERATIONS].join(", ")}) is unavailable over the loopback transport; every other operation keeps its Unix socket contract.`,
]);

const stringInventoryLimitation =
  "Only Ghidra-defined string Data is observed; packed or undefined string bytes may be absent. Completeness applies to that inventory, and an empty search does not establish that text is absent from the artifact. If an address is known, use read_bytes and xrefs to inspect bytes and references.";

const searchLimitation =
  "Regex mode uses Java Pattern semantics. Matcher or compiler stack exhaustion returns a resource constraint without closing the session; literal mode avoids regex recursion and returns complete matching values.";

/** Attached to an empty xrefs result: absence of resolved references is not proof. */
export const ghidraEmptyXrefsLimitation =
  "Ghidra's ReferenceManager returned no actionable references to this address in this session. An empty list reflects what this analysis resolved, not proof that the address is unreferenced; synthetic entry-point references are omitted. No independent in-product cross-check exists for this empty result: surrounding disassembly can confirm direct references at a code address, and data or string addresses need an external disassembly scan (for example otool -tV, pairing adrp with add or ldr) before concluding there are no xrefs.";

/** Attached to an empty incoming-reference facet of a function result. */
export const ghidraEmptyIncomingReferencesLimitation =
  "Ghidra's ReferenceManager returned no actionable incoming references for this function in this session. An empty incoming list reflects what this analysis resolved, not proof that nothing references this function; synthetic entry-point references are omitted. Incoming references have no independent in-product check and require scanning other code (for example an external otool -tV adrp/add pairing) before concluding there are none.";

/**
 * Attached to an empty incoming-reference facet of an analyzed-function
 * dossier, which omits synthetic entry-point references and excludes sources
 * inside the function's own body.
 */
export const ghidraEmptyDossierIncomingLimitation =
  "Ghidra's ReferenceManager returned no actionable incoming references from outside this function's body in this session. An empty incoming list reflects what this analysis resolved, not proof that nothing references this function: synthetic entry-point references are omitted before the dossier's body filter, and sources inside the body are excluded (a self-recursive call is one), so the list can be empty even when such edges exist. In-body edges remain visible in the outgoing references and disassembly, and procedure_references(incoming) reads the same ReferenceManager stream without the in-body exclusion (it omits synthetic entry-point references as well) to separate the cases. Sources outside the program's observed references still require an external scan (for example otool -tV, pairing adrp with add or ldr) before concluding there are none.";

/** Attached to an empty outgoing-reference facet of an external function. */
export const ghidraEmptyExternalOutgoingLimitation =
  "Ghidra's ReferenceManager returned no actionable outgoing references for this external function in this session. An external function's defining body is not part of this program database, so its outgoing list cannot describe what the function references: this program's call sites (its incoming references and callers) and the defining artifact are the checks before concluding anything about its behavior.";

/** Attached to an empty outgoing-reference facet of a function result. */
export const ghidraEmptyOutgoingReferencesLimitation =
  "Ghidra's ReferenceManager returned no actionable outgoing references for this function in this session. An empty outgoing list reflects what this analysis resolved, not proof that the function references nothing; synthetic entry-point references are omitted. The function's own disassembly is an independent check for direct outgoing references before concluding there are none.";

/** Attached to an empty outgoing-reference list of one instruction result. */
export const ghidraEmptyInstructionOutgoingLimitation =
  "Ghidra's ReferenceManager returned no actionable outgoing references from this instruction in this session. An empty list reflects what this analysis resolved, not proof that the instruction references nothing. The instruction's own disassembly is an independent check for direct outgoing references (a direct operand naming a target with no recorded reference contradicts the empty result) before concluding there are none.";

/** Seeds apply before a fresh import's auto-analysis; other sources refuse them. */
const seedSessionRestriction: Readonly<Record<GhidraSessionSource, string>> = {
  "fresh-import": "",
  "existing-project":
    " without REA_GHIDRA_PROJECT_PATH and REA_GHIDRA_PROGRAM_NAME, because seeds apply only to a fresh import",
  "owned-checkpoint":
    " without REA_GHIDRA_CHECKPOINT_DIR, because checkpoints do not admit seeds",
};

/**
 * Declared-entry recovery for code that Ghidra auto-analysis did not reach.
 * It names the seed mechanism without asserting that any address holds code.
 */
export const ghidraFunctionSeedRecovery = (
  source: GhidraSessionSource,
): string =>
  `Code that auto-analysis did not reach, such as a handler entered only through a runtime-filled dispatch table, has no Ghidra function. To analyze it from a known entry address, declare that address as a \`function\` seed in REA_GHIDRA_SEED_FILE for a new REA process${seedSessionRestriction[source]}; that session's seed outcome limitation counts created and failed function seeds.`;

/** Attached to a not_in_procedure result: absence from the function inventory is not proof of data. */
export const ghidraNotInProcedureLimitation = (
  source: GhidraSessionSource,
): string =>
  `Ghidra has no function at or containing this address in this session. This reflects the current function inventory, not proof that the address holds no code. ${ghidraFunctionSeedRecovery(source)}`;

/**
 * Attached to a not-in-listing instruction: Ghidra attempted no decode, so the
 * answer does not show the bytes are data. Names the `code` seed recovery.
 */
export const ghidraNotInListingLimitation = (
  source: GhidraSessionSource,
): string =>
  `Ghidra's listing has no instruction or defined data at this address in this session, so no decode was attempted; this is not proof that the bytes are not code. If they are initialized code that auto-analysis did not reach, declare the address as a \`code\` seed, or a \`function\` seed for an entry point, in REA_GHIDRA_SEED_FILE for a new REA process${seedSessionRestriction[source]}; that session's seed outcome limitation counts decoded, failed and unmapped seeds.`;

/**
 * Facts every operation in one Ghidra session shares. They describe the
 * session, not the call, so the session owner can state them once.
 */
export const ghidraSessionCommonLimitations = (
  source: GhidraSessionSource = "fresh-import",
  transport: GhidraTransportKind = "unix-socket",
  cancelGrace?: GhidraCancelGrace,
): readonly string[] => [
  ...ghidraHealthLimitations(source, transport, cancelGrace),
  "Default-space addresses use lowercase 0x-prefixed hexadecimal; other address spaces use <percent-encoded-space>:0x<hex>.",
];

/** Limitation text for one admitted operation, including the common base. */
export const limitationsFor = (
  operation: string,
  source: GhidraSessionSource = "fresh-import",
  transport: GhidraTransportKind = "unix-socket",
): readonly string[] => [
  ...ghidraSessionCommonLimitations(source, transport),
  ...ghidraOperationLimitations(operation, source),
];

/** Limitation text that belongs to one operation, without the session base. */
export const ghidraOperationLimitations = (
  operation: string,
  source: GhidraSessionSource = "fresh-import",
): readonly string[] => {
  switch (operation) {
    case "read_binary_inventory_summary":
      return [
        stringInventoryLimitation,
        "Counts use the complete defined-string inventory and the same local/external function inventory as list_strings and list_procedures. They do not establish discovery of undefined strings or unidentified functions.",
        "Memory-block end addresses are exclusive; segment lengths use those observed address coordinates.",
      ];
    case "annotate_native_function":
      return [
        "Names use Ghidra USER_DEFINED source. Name writes accept a leaf name or a fully qualified name within the existing namespace; readback uses the fully qualified name and can be reused without adding namespace prefixes. Edits retain the current namespace; other namespace-like text remains literal leaf-name text. Regular comments map to PRE and inline comments to EOL at the exact function entry. Changes commit together after readback and refreshed analysis; failure rolls them all back.",
        "A signature is one C prototype, parsed by Ghidra's C parser against the database's types and applied with USER_DEFINED source and Ghidra-assigned parameter storage; annotations.signature_source reports that source. The prototype's function name is not applied. When the function has no calling convention and the prototype names none, the compiler specification's default convention, which Ghidra uses to assign that storage, is recorded; annotations.calling_convention reports the result. const, volatile, restrict, __unaligned and __w64 have no Ghidra representation and are not recorded; dropped_qualifiers lists each one with its line, column and parameter. _Noreturn is applied.",
        "Refused with nothing applied: a thunk; an undefined type; a type name the database holds as different types; attributes, __declspec, _Alignas and asm labels; __ptr32, __ptr64, __near and __far; storage-class and inline specifiers; preprocessor directives; string and character literals; a function body, default argument or second declaration; function-pointer parameters; a repeated parameter name; a prototype Ghidra would apply differently (an array parameter, a parameter name another symbol holds, a calling convention the compiler specification lacks); and a prototype Ghidra's parser reports a diagnostic for. An undefined type name without struct, union or enum is reported as a syntax error at the next token. Ghidra's C parser cannot be cancelled: signature_max_utf16 (default 2048, range 16..4096) bounds the prototype's length and parenthesis_max_depth (default 8, range 1..12) its nesting.",
        "Annotation text rejects NUL and unpaired Unicode surrogates before mutation, with the field and UTF-16 index in the error. Supported Unicode and line endings are preserved.",
        source === "owned-checkpoint"
          ? "Metadata edits invalidate immutable analysis snapshots. Normal close saves edits to the owned checkpoint; cancellation or process failure can lose edits after the last successful save. CLI returns the updated dossier before cleanup."
          : "Metadata edits invalidate immutable analysis snapshots and are discarded on close. CLI returns the updated dossier before session cleanup; this is not a saved Ghidra project.",
      ];
    case "define_native_data_types":
      return [
        "Definitions are parsed by Ghidra's C parser and stored in category /rea_caller_defined; inspect_native_data_type reports them with source caller-defined. They are the caller's assertions about layout, not observations of the target. Layout follows the program's data organization. Applied as written: #pragma pack (including push and pop), bit-fields, flexible and zero-length array members (stored with size 0), enum values, several typedef declarators, and function-pointer members and typedefs of the form ret (*name)(parameters), including (**name) and (*name[N]) and a calling convention written before the parenthesis. Each function-pointer type is stored as owner.member, or typedef.target for a typedef, and inspect_native_data_type reports its prototype as function_definition. const, volatile, restrict, __unaligned and __w64 have no Ghidra representation and are not recorded; dropped_qualifiers lists each one with its line and column.",
        "Refused with nothing stored: a type name the database already holds in any category, unless it is an equivalent caller-defined type, which reports unchanged; a member type name the database holds as different types; attributes (including packed, aligned and [[...]]), __declspec, __readableTo, _Alignas and asm labels; __ptr32, __ptr64, __near and __far; __pragma, _Static_assert and Objective-C @ blocks; storage-class specifiers; variable declarations and any statement that is not a struct, union, enum or typedef definition; preprocessor directives other than #pragma pack in a form Ghidra applies; string and character literals; function declarations and function types; in a function pointer, an empty parameter list (write (void)), a calling convention inside the parenthesis, _Noreturn, a parameter without a known type and a nested function-pointer parameter (typedef it instead); structs, unions or enums without members, including the empty enum Ghidra invents for an undefined tag; repeated member names; unnamed struct, union or enum definitions other than a typedef of an unnamed struct or union; an enum value, array size or bit-field width other than one decimal or hex integer literal within int, optionally negated (Ghidra evaluates expressions differently from C; write the computed value); a type chained more than 256 levels deep; and text Ghidra's parser reports a diagnostic for, such as a repeated enumerator name. Ghidra's C parser cannot be cancelled: declarations_max_utf16 (default 4096, range 16..8192) bounds the text's length, and a parenthesis outside a function-pointer declarator is refused, since Ghidra stores no other parenthesized form in a definition as written; split larger sets across calls.",
        source === "owned-checkpoint"
          ? "Metadata edits invalidate immutable analysis snapshots. Normal close saves edits to the owned checkpoint; cancellation or process failure can lose edits after the last successful save."
          : "Metadata edits invalidate immutable analysis snapshots and are discarded on close; this is not a saved Ghidra project.",
      ];
    case "set_address_name":
    case "set_addresses_names":
      return [
        "Names use Ghidra USER_DEFINED source. A local function entry renames that function; any other mapped address receives a new or renamed primary label. Existing symbols retain their namespace and accept leaf names or qualified names within that namespace; qualified readback can be reused without adding namespace prefixes. Readback compares the primary symbol name.",
        operation === "set_address_name"
          ? "A name held by another address in the destination namespace is not moved; a false result reports its reason in raw_result.failures."
          : "set_addresses_names decides every address from the names held before the batch: addresses requesting one destination name, or a name another selected address holds, are rejected rather than ordered. Others apply in their own transactions. raw_result.failures gives each failure's reason; raw_result.conflicts lists each contested name once with its requesting and holding addresses.",
        source === "owned-checkpoint"
          ? "Metadata edits invalidate immutable analysis snapshots. Normal close saves edits to the owned checkpoint; cancellation or process failure can lose edits after the last successful save."
          : "Metadata edits invalidate immutable analysis snapshots and are discarded on close; this is not a saved Ghidra project.",
      ];
    case "inspect_native_load_image":
      return [ghidraLoadImageVerificationNote()];
    case "read_bytes":
      return [
        "Bytes reflect Ghidra's initialized memory, including loader fixups. Reads stop at an unmapped or uninitialized byte and report completeness explicitly.",
      ];
    case "search_bytes":
      return [
        "Searches contiguous eligible initialized loader-adjusted memory in provider address order, including across adjacent blocks. Bounds and page coverage ends are inclusive. Unbounded searches separately list skipped unloaded blocks and loaded overlays; use an overlay address-space bound to search it. Uninitialized blocks are listed separately and break search runs. Overlapping matches are included. A cursor resumes the same target, profile and query; it does not pin match metadata. Procedure names and other match metadata are read live on each page, so a rename in this session between pages appears on later pages. Cancellation discards the active search and returns no successful partial page.",
      ];
    case "search_instructions":
      return [
        "Searches instructions in Ghidra's Listing in address order; bytes that auto-analysis did not disassemble are not searched, so an empty result does not establish that a constant or instruction is absent. Scalars come from decoded immediate operand objects; constants built across several instructions (for example movz/movk or lui/addi pairs) or loaded from data are not reconstructed. The decompiler is not used.",
        "Each page examines at most ghidra.instruction_search_max_instructions instructions (REA_GHIDRA_INSTRUCTION_SEARCH_MAX_INSTRUCTIONS, default 1000000). A page that reaches it returns its matches with truncated true and a next_cursor; continue with that cursor or raise the setting with update_analysis_settings. A cursor resumes the same target, profile, query and scope; procedure names are read live on each page.",
        "An unbounded search covers loaded, initialized, non-overlay memory and lists skipped blocks; start/end select any address space, including an overlay. Regex mode uses Java Pattern semantics.",
      ];
    case "address_to_file_offset":
      return [
        "Offsets come from Ghidra source-byte mappings, not virtual-address arithmetic. Uninitialized memory, missing mappings and ambiguous mappings fail explicitly.",
      ];
    case "list_documents":
      return [
        "A headless Ghidra session contains exactly one imported Program, unlike Hopper's multi-document GUI session.",
      ];
    case "list_names":
      return [
        "The symbol inventory includes memory and external symbols, including dynamic symbols, but excludes variable and no-address namespace records.",
      ];
    case "list_procedures":
    case "procedure_address":
      return [
        "External functions and local thunks are distinct; procedure metadata identifies both and preserves a thunk target when Ghidra resolves one.",
        "The inventory lists Ghidra functions. Code Ghidra disassembled without creating a function, such as main in a stripped ELF, is absent: list_names reports it as a label, and procedure_pseudo_code decompiles it by address.",
      ];
    case "list_strings":
      return [
        stringInventoryLimitation,
        "Charset is reported, while a non-missing terminator cannot distinguish a present terminator from a fixed or Pascal layout.",
      ];
    case "resolve_containing_procedure":
      return [
        "An exact external entry resolves to its observed function identity even when its body is empty. This does not establish mapped executable bytes or containment of nearby external addresses.",
      ];
    case "list_segments":
      return [
        "Memory-block end addresses are exclusive; permissions come from Ghidra MemoryBlock flags rather than inference from section names.",
      ];
    case "search_procedures":
      return [searchLimitation];
    case "search_strings":
      return [stringInventoryLimitation, searchLimitation];
    case "procedure_pseudo_code":
      return [
        "Pseudocode is Ghidra decompiler output, not original source and not text-equivalent to Hopper output.",
        "External functions and functions without an analyzable body return null; other decompiler failures remain explicit.",
      ];
    case "read_function_instructions":
      return [
        "This fast path reads only the requested function and does not invoke the decompiler or whole-program string/name inventories.",
        "Instruction text is Ghidra-specific and does not claim textual equivalence with Hopper output.",
      ];
    case "procedure_assembly":
      return [
        "Assembly is Ghidra Listing text and does not claim textual equivalence with Hopper output.",
      ];
    case "procedure_callers":
    case "procedure_callees":
      return [];
    case "xrefs":
      return [
        "The direct address list projects exact Ghidra references to one address but does not expose their kinds; procedure_references and analyze_function preserve available kind metadata.",
        "Synthetic Ghidra entry-point references without actionable memory sources are omitted.",
      ];
    case "procedure_references":
      return [
        "References cover the complete Ghidra function-body AddressSet and exact entry, including instruction-interior destinations and embedded-data sources; an enclosing address span does not establish function ownership.",
        "Reference kinds are direct Ghidra ReferenceManager observations; unresolved computed flows without a target are absent and remain unknown.",
        "Synthetic Ghidra entry-point references without actionable memory sources are omitted.",
      ];
    case "analyze_function":
      return [
        "References cover the complete Ghidra function-body AddressSet and exact entry. Dossier incoming edges omit sources owned by that function; procedure_references also retains those internal edges.",
        "The dossier combines Ghidra FunctionManager, Listing, ReferenceManager, BasicBlockModel, and decompiler observations; provider-specific pseudocode and assembly are not cross-provider text invariants.",
        "Resolved reference metadata identifies computed, indirect, external, call, jump, and data edges; unresolved targetless flows remain unknown, and function classifications distinguish thunks and externals.",
        "Synthetic Ghidra entry-point references without actionable memory sources are omitted.",
        "The Java bridge serializes one function request per Program. Decompilation runs until completion or caller cancellation unless REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS sets a per-function limit. That limit stops the requested decompile without requesting session closure; caller cancellation requests session closure.",
      ];
    default:
      return [];
  }
};

/** Provider-neutral capabilities advertised by every non-Windows Ghidra session. */
export const CAPABILITIES: readonly CapabilityDescriptor[] = Object.freeze(
  providerOperations.map((operation) => {
    return Object.freeze({
      provider: GHIDRA_PROVIDER_IDENTITY,
      operation,
      ...(operation === "analyze_function"
        ? { nativeValueFlow: { status: "supported" as const } }
        : {}),
      available: true,
      reason: null,
      // Dossier projections and instruction-search pages consume runtime
      // budgets. Reobserve even an imported snapshot so a raised or lowered budget cannot replay stale flow coverage.
      // The Java bridge keeps completed decompilations of the current Program
      // state, so reobserving does not run the native decompiler again.
      ...(GHIDRA_MUTATING_OPERATIONS.has(operation) ||
      operation === "list_documents"
        ? {}
        : {
            cachePolicy:
              operation === "analyze_function" ||
              operation === "search_instructions"
                ? ("live" as const)
                : ("snapshot" as const),
          }),
      effects: Object.freeze({
        mutatesArtifact: GHIDRA_MUTATING_OPERATIONS.has(operation),
        launchesProcess: true,
        mayShowUi: false,
        mayAccessNetwork: false,
        mayWriteFilesystem: true,
        changesPermissions: false,
        requiresRoot: false,
      }),
      limitations: Object.freeze(limitationsFor(operation)),
    });
  }),
);

/** Preserve operation-specific caveats while describing the opted-in lifecycle. */
export const checkpointCapabilities = (): readonly CapabilityDescriptor[] =>
  CAPABILITIES.map((capability) => ({
    ...capability,
    limitations: limitationsFor(capability.operation, "owned-checkpoint"),
  }));

/** Read-only project mode retains precise unavailable mutation capabilities. */
export const existingProjectCapabilities = (
  platform: NodeJS.Platform,
): readonly CapabilityDescriptor[] =>
  CAPABILITIES.map((capability): CapabilityDescriptor => {
    const limitations = limitationsFor(
      capability.operation === "binary_overview"
        ? "read_binary_inventory_summary"
        : capability.operation,
      "existing-project",
    );
    if (platform === "win32")
      return {
        ...capability,
        limitations,
        available: false,
        reason: EXISTING_PROJECT_WINDOWS_UNAVAILABLE,
        availabilityCode: "unsupported_host",
        remediation: EXISTING_PROJECT_WINDOWS_REMEDIATION,
      };
    if (capability.effects.mutatesArtifact)
      return {
        ...capability,
        limitations,
        available: false,
        reason: "Existing Ghidra project sessions are read-only.",
        availabilityCode: "open_options_invalid",
        userMessage:
          "This Ghidra project session is read-only; the requested edit was not applied.",
        remediation:
          "Continue inspecting the selected project. To make session-only edits, start a separate REA session with REA_GHIDRA_PROJECT_PATH and REA_GHIDRA_PROGRAM_NAME unset, then open a fresh Ghidra import. It is a separate ephemeral analysis and does not preserve the selected project's state.",
      };
    return { ...capability, limitations };
  });

/**
 * The loopback transport opens a TCP listener Node connects to on `127.0.0.1`,
 * so the session accesses the network even though the Unix socket default does
 * not. Session status reports the effect from the descriptor.
 */
export const declareLoopbackNetworkEffect = (
  descriptor: CapabilityDescriptor,
): CapabilityDescriptor =>
  Object.freeze({
    ...descriptor,
    effects: Object.freeze({ ...descriptor.effects, mayAccessNetwork: true }),
  });

/** Capabilities advertised when a POSIX host selects the loopback transport. */
export const loopbackTransportCapabilities =
  (): readonly CapabilityDescriptor[] =>
    Object.freeze(
      CAPABILITIES.map((capability): CapabilityDescriptor => {
        const limitations = Object.freeze([
          ...limitationsFor(
            capability.operation,
            "fresh-import",
            "authenticated-loopback-tcp",
          ),
          ...loopbackTransportLimitations,
        ]);
        if (!capability.effects.mutatesArtifact)
          return declareLoopbackNetworkEffect(
            Object.freeze({ ...capability, limitations }),
          );
        // The selected transport, not the host, withholds mutation; no provider
        // rejection code describes that, so only the reason is published.
        const { availabilityCode: _hostCode, ...descriptor } = capability;
        return declareLoopbackNetworkEffect(
          Object.freeze({
            ...descriptor,
            available: false,
            reason: LOOPBACK_TRANSPORT_MUTATION_REASON,
            limitations,
          }),
        );
      }),
    );

/** Capabilities advertised for the experimental Windows x64 P0 boundary. */
export const windowsP0Capabilities = (
  readiness: WindowsNativeReadiness = inspectWindowsNativeReadiness("win32"),
): readonly CapabilityDescriptor[] => {
  return Object.freeze(
    CAPABILITIES.map((capability): CapabilityDescriptor => {
      const limitations = Object.freeze([
        ...limitationsFor(
          capability.operation,
          "fresh-import",
          "authenticated-loopback-tcp",
        ),
        ...windowsP0Limitations,
      ]);
      if (capability.effects.mutatesArtifact)
        return Object.freeze({
          ...capability,
          available: false,
          reason: "Windows Ghidra P0 does not admit database mutation.",
          availabilityCode: "unsupported_host",
          remediation:
            "Windows Ghidra P0 is read-only. No configuration flag enables database edits. Continue read-only analysis here, or run a separate REA session inside WSL2/Linux with Linux Ghidra and a supported Linux JDK, then reopen the target as a fresh import for annotations. Run the MCP server inside that runtime too; changing the Windows registration does not enable mutation.",
          limitations,
        });
      return readiness.available
        ? Object.freeze({ ...capability, limitations })
        : Object.freeze({
            ...capability,
            available: false,
            reason: readiness.reason,
            availabilityCode: readiness.code,
            remediation: readiness.remediation,
            limitations,
          });
    }),
  );
};
