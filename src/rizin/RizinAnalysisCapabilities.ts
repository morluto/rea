import type {
  CapabilityDescriptor,
  ProviderAvailability,
} from "../ports/AnalysisProvider.js";
import {
  RIZIN_ANALYSIS_OPERATIONS,
  RIZIN_ANALYSIS_PROVIDER_IDENTITY,
  RIZIN_MUTATING_OPERATIONS,
  type RizinAnalysisOperation,
} from "./RizinAnalysisProviderMetadata.js";

const IMPLEMENTED_OPERATIONS: ReadonlySet<RizinAnalysisOperation> = new Set([
  "list_documents",
  "list_procedures",
  "list_names",
  "list_strings",
  "list_segments",
  "read_bytes",
  "address_name",
  "address_to_file_offset",
  "read_binary_inventory_summary",
  "procedure_address",
  "procedure_callers",
  "procedure_callees",
  "procedure_assembly",
  "procedure_pseudo_code",
  "procedure_info",
  "procedure_references",
  "resolve_native_call_targets",
  "read_function_instructions",
  "xrefs",
  "search_procedures",
  "search_strings",
  "resolve_containing_procedure",
  "inspect_native_load_image",
  "analyze_function",
  "set_address_name",
  "set_addresses_names",
  "annotate_native_function",
  "search_bytes",
  "inspect_native_instruction",
  "search_instructions",
  "inspect_native_data_type",
  "define_native_data_types",
]);

const NOT_IMPLEMENTED_REASON =
  "REA's rizin deep-analysis provider does not implement this operation in this build.";

const SESSION_EFFECTS = {
  mutatesArtifact: false,
  launchesProcess: true,
  mayShowUi: false,
  mayAccessNetwork: true,
  mayWriteFilesystem: true,
  changesPermissions: false,
  requiresRoot: false,
} as const;

const DOCUMENT_EFFECTS = {
  ...SESSION_EFFECTS,
  launchesProcess: false,
  mayAccessNetwork: false,
  mayWriteFilesystem: false,
} as const;

const limitationsFor = (
  operation: RizinAnalysisOperation,
): readonly string[] => {
  switch (operation) {
    case "list_documents":
      return [
        "The single document name is the caller-selected artifact basename.",
      ];
    case "procedure_pseudo_code":
      return [
        "Rizin 0.9.1 has no built-in C decompiler command. REA uses `pdg` (rz-ghidra) or `pdd` (jsdec) when the corresponding core plugin is installed, otherwise `plf` returns RzIL lifted intermediate representation; all are provider-specific representations, not original source and not comparable with another provider's pseudocode.",
      ];
    case "search_instructions":
      return [
        "Rizin searches instructions inside analyzed functions by mnemonic (literal or regex) and operand text over the whole program, explicit start/end bounds or one procedure; instructions outside analyzed functions are not searched, scalar criteria are not supported in this build, and operand text is matched against rizin's opcode operand strings.",
      ];
    case "inspect_native_instruction":
      return [
        "Rizin ao reports mnemonic, disassembly, flow type and xref addresses; operand tokens come from opex operand descriptors and the opcode text, while memory addressing modes and read/write/indirect/computed reference flags are not exposed.",
      ];
    case "list_procedures":
    case "search_procedures":
      return [
        "Rizin procedure entries come from aaa; procedures at rizin import stub addresses are reported as external thunks without a resolved thunk target, and local thunks are not classified.",
      ];
    case "list_names":
      return [
        "Names come from rizin's symbol inventory (isj) and flag database (flj); register and structural flags are excluded and symbol metadata reflects rizin's own report.",
      ];
    case "resolve_native_call_targets":
      return [
        "Call targets come from rizin ao jump and CALL xrefs; computed targets that rizin does not resolve remain unknown.",
      ];
    case "procedure_references":
      return [
        "Reference edges come from rizin axtj/afxj; CALL edges resolve procedure identities, and read/write/indirect/computed reference flags are not reported.",
      ];
    case "analyze_function":
      return [
        "The pseudocode facet uses `pdg` (rz-ghidra) or `pdd` (jsdec) when the corresponding core plugin is installed, otherwise RzIL lifted intermediate representation from `plf`; callers, callees, references, strings, names and basic blocks are assembled from rizin function analysis.",
      ];
    case "inspect_native_data_type":
      return [
        "Only type-name inspection is supported; address-linked type inspection is not.",
      ];
    default:
      return [
        "Rizin analysis semantics follow the installed build; REA has not verified this operation against a concrete rizin version in this build.",
        "For raw-binary targets, REA launches Rizin with -n -E little -a -b -m -s from the target declaration; Rizin's resulting mapping is not separately verified.",
      ];
  }
};

export const rizinAnalysisCapabilities = (
  availability: ProviderAvailability,
  implemented: ReadonlySet<RizinAnalysisOperation> = IMPLEMENTED_OPERATIONS,
): readonly CapabilityDescriptor[] =>
  RIZIN_ANALYSIS_OPERATIONS.map((operation) => {
    const documentOnly = operation === "list_documents";
    const available =
      implemented.has(operation) &&
      (documentOnly || availability.status === "available");
    return {
      provider: RIZIN_ANALYSIS_PROVIDER_IDENTITY,
      operation,
      ...(available
        ? ({ available: true, reason: null } as const)
        : ({
            available: false,
            reason: !implemented.has(operation)
              ? NOT_IMPLEMENTED_REASON
              : availability.status === "unavailable"
                ? availability.reason
                : NOT_IMPLEMENTED_REASON,
            ...(implemented.has(operation) &&
            availability.status === "unavailable"
              ? { availabilityCode: availability.code }
              : {}),
          } as const)),
      cachePolicy: operation === "list_documents" ? "snapshot" : "live",
      effects:
        operation === "list_documents" ? DOCUMENT_EFFECTS : SESSION_EFFECTS,
      limitations: limitationsFor(operation),
      ...(RIZIN_MUTATING_OPERATIONS.has(operation)
        ? { effects: { ...SESSION_EFFECTS, mayWriteFilesystem: true } }
        : {}),
    };
  });
