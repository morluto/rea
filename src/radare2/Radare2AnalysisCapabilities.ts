import type {
  CapabilityDescriptor,
  ProviderAvailability,
} from "../ports/AnalysisProvider.js";
import {
  RADARE2_ANALYSIS_OPERATIONS,
  RADARE2_ANALYSIS_PROVIDER_IDENTITY,
  RADARE2_MUTATING_OPERATIONS,
  type Radare2AnalysisOperation,
} from "./Radare2AnalysisProviderMetadata.js";

const IMPLEMENTED_OPERATIONS: ReadonlySet<Radare2AnalysisOperation> = new Set([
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
  "REA's radare2 deep-analysis provider does not implement this operation in this build.";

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
  operation: Radare2AnalysisOperation,
): readonly string[] =>
  operation === "list_documents"
    ? ["The single document name is the caller-selected artifact basename."]
    : [
        "Radare2 analysis semantics follow the installed build; REA has not verified this operation against a concrete radare2 version in this build.",
      ];

export const radare2AnalysisCapabilities = (
  availability: ProviderAvailability,
  implemented: ReadonlySet<Radare2AnalysisOperation> = IMPLEMENTED_OPERATIONS,
): readonly CapabilityDescriptor[] =>
  RADARE2_ANALYSIS_OPERATIONS.map((operation) => {
    const documentOnly = operation === "list_documents";
    const available =
      implemented.has(operation) &&
      (documentOnly || availability.status === "available");
    return {
      provider: RADARE2_ANALYSIS_PROVIDER_IDENTITY,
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
      ...(RADARE2_MUTATING_OPERATIONS.has(operation)
        ? { effects: { ...SESSION_EFFECTS, mayWriteFilesystem: true } }
        : {}),
    };
  });
