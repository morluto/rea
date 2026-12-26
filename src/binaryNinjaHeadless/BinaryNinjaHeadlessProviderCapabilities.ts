import type {
  AnalysisOperation,
  CapabilityDescriptor,
  ProviderIdentity,
} from "../ports/AnalysisProvider.js";

export const BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY: ProviderIdentity =
  Object.freeze({
    id: "binary-ninja-headless",
    name: "Binary Ninja headless adapter",
    version: "1",
  });

export const BINARY_NINJA_HEADLESS_OPERATIONS = Object.freeze([
  "list_documents",
  "list_procedures",
  "search_procedures",
  "list_strings",
  "search_strings",
  "procedure_address",
  "procedure_pseudo_code",
  "procedure_assembly",
  "procedure_callers",
  "procedure_callees",
  "read_function_instructions",
  "xrefs",
  "resolve_containing_procedure",
  "analyze_function",
] as const satisfies readonly Exclude<AnalysisOperation, "health">[]);
export type BinaryNinjaHeadlessOperation =
  (typeof BINARY_NINJA_HEADLESS_OPERATIONS)[number];

const operationSet: ReadonlySet<string> = new Set(
  BINARY_NINJA_HEADLESS_OPERATIONS,
);

export const isBinaryNinjaHeadlessOperation = (
  operation: string,
): operation is BinaryNinjaHeadlessOperation => operationSet.has(operation);

export const BINARY_NINJA_HEADLESS_LIMITATIONS = Object.freeze([
  "The profile identifies the adapter version. Raw results and health report the startup core version.",
  "REA verifies the Raw digest before default read-only analysis in its own Python process. User settings, user plugins and repository plugins are disabled. No database is created or saved.",
  "Live results only. REA never replays snapshots.",
  "Cancellation or startup timeout stops the interpreter. The next request reloads and reanalyzes.",
  "The engine enforces headless licensing. REA neither checks nor changes the license and reports refusals.",
]);

const PSEUDO_C_LIMITATION =
  "Binary Ninja Pseudo C reconstructs code. It can differ from source and other decompilers.";
const STRING_LIMITATION =
  "Detected strings include engine type and byte length. Missing matches cannot rule out packed or untyped text.";
const SYMBOL_LIMITATION =
  "Generated sub_ symbols have default source. Thunk targets require one callee.";
const NAME_LIMITATION = `Exact selectors accept short, full and raw names. ${SYMBOL_LIMITATION}`;
const SEARCH_LIMITATION = `Search checks primary, short, full and raw names. ${SYMBOL_LIMITATION}`;

export const binaryNinjaHeadlessLimitationsFor = (
  operation: string,
  scope: "observation" | "result" = "observation",
): readonly string[] => {
  const common =
    scope === "observation" ? BINARY_NINJA_HEADLESS_LIMITATIONS : [];
  switch (operation) {
    case "search_procedures":
      return [...common, SEARCH_LIMITATION];
    case "list_procedures":
    case "procedure_address":
      return [...common, NAME_LIMITATION];
    case "list_strings":
    case "search_strings":
      return [...common, STRING_LIMITATION];
    case "procedure_pseudo_code":
      return [...common, PSEUDO_C_LIMITATION];
    case "procedure_assembly":
    case "read_function_instructions":
      return [
        ...common,
        "Instruction text is Binary Ninja disassembly without variable annotations and does not claim textual equivalence with other providers.",
      ];
    case "procedure_callers":
      return [
        ...common,
        "For functions, Binary Ninja reports caller sites. For targets without a body, REA reports procedures containing call, code or data references. Indirect callers may be missing.",
      ];
    case "procedure_callees":
      return [
        ...common,
        "Callees are resolved direct call targets, including import slots named by their symbol. Call sites without a resolved target are reported as partial coverage.",
      ];
    case "xrefs":
      return [
        ...common,
        "Address references combine Binary Ninja code references and data references to the exact address; references through unresolved indirect flow remain unknown.",
      ];
    case "resolve_containing_procedure":
      return [
        ...common,
        "Containment uses Binary Ninja function address ranges and segment membership; overlapping functions resolve to the lowest entry address.",
      ];
    case "analyze_function":
      return [
        ...common,
        PSEUDO_C_LIMITATION,
        NAME_LIMITATION,
        STRING_LIMITATION,
        "Incoming references cover entry and block starts only. Edges distinguish code, call and data without typed flags.",
        "Block ends are inclusive. Successors are outgoing edge targets.",
      ];
    default:
      return common;
  }
};

export const binaryNinjaHeadlessCapabilities =
  (): readonly CapabilityDescriptor[] =>
    Object.freeze(
      BINARY_NINJA_HEADLESS_OPERATIONS.map((operation) =>
        Object.freeze({
          provider: BINARY_NINJA_HEADLESS_PROVIDER_IDENTITY,
          operation,
          available: true as const,
          reason: null,
          cachePolicy: "live" as const,
          effects: Object.freeze({
            mutatesArtifact: false,
            launchesProcess: true,
            mayShowUi: false,
            mayAccessNetwork: false,
            mayWriteFilesystem: true,
            changesPermissions: false,
            requiresRoot: false,
          }),
          limitations: Object.freeze(
            binaryNinjaHeadlessLimitationsFor(operation),
          ),
        }),
      ),
    );
