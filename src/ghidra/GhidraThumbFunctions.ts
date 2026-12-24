import type { ArchitectureVariant } from "../domain/architectureVariant.js";

export const GHIDRA_THUMB_REFERENCED_FUNCTIONS =
  "thumb-referenced-code-v1" as const;
export const GHIDRA_SHARED_RETURN_HANDLING = [
  "ghidra-default",
  "contiguous-functions",
] as const;
export type GhidraSharedReturnHandling =
  (typeof GHIDRA_SHARED_RETURN_HANDLING)[number];

export interface GhidraThumbFunctionDiscovery {
  readonly policy: typeof GHIDRA_THUMB_REFERENCED_FUNCTIONS;
  readonly shared_returns: GhidraSharedReturnHandling;
}

export const ghidraThumbFunctionDiscovery = (
  variant: ArchitectureVariant | undefined,
): GhidraThumbFunctionDiscovery | undefined =>
  variant === undefined
    ? undefined
    : {
        policy: GHIDRA_THUMB_REFERENCED_FUNCTIONS,
        shared_returns:
          variant === "armv6-m" ? "ghidra-default" : "contiguous-functions",
      };

export interface GhidraThumbReferencedFunctionReport {
  readonly policy: typeof GHIDRA_THUMB_REFERENCED_FUNCTIONS;
  readonly shared_returns: GhidraSharedReturnHandling;
  readonly added: number;
  readonly switch_targets: number;
  readonly finished: boolean;
}

const SHARED_RETURN_ANALYZER = "Shared Return Calls";
const CONTIGUOUS_FUNCTIONS_OPTION = "Assume Contiguous Functions Only";

export interface GhidraCallerAnalyzers {
  readonly disabled: readonly string[] | undefined;
  readonly options:
    | readonly {
        readonly analyzer: string;
        readonly option: string;
        readonly value: unknown;
      }[]
    | undefined;
}

const expectedSharedReturns = (
  discovery: GhidraThumbFunctionDiscovery,
  { disabled, options }: GhidraCallerAnalyzers,
): GhidraSharedReturnHandling => {
  if (disabled?.includes(SHARED_RETURN_ANALYZER) === true)
    return "ghidra-default";
  const chosen = options?.find(
    ({ analyzer, option }) =>
      analyzer === SHARED_RETURN_ANALYZER &&
      option === CONTIGUOUS_FUNCTIONS_OPTION,
  );
  if (chosen === undefined) return discovery.shared_returns;
  return chosen.value === true ? "contiguous-functions" : "ghidra-default";
};

export const ghidraThumbReferencedFunctionFailure = (
  discovery: GhidraThumbFunctionDiscovery | undefined,
  report: GhidraThumbReferencedFunctionReport | undefined,
  callerAnalyzers: GhidraCallerAnalyzers,
): string | undefined => {
  if (discovery === undefined)
    return report === undefined
      ? undefined
      : "The Ghidra session reported a Thumb function step that the profile did not commit.";
  if (report === undefined)
    return `The Ghidra session did not report the committed Thumb function step ${discovery.policy}, so REA cannot tell whether the function list is complete.`;
  const expected = expectedSharedReturns(discovery, callerAnalyzers);
  return report.shared_returns === expected
    ? undefined
    : `The Ghidra session handled jumps between functions as ${report.shared_returns}, not as the committed ${expected}.`;
};

export const ghidraThumbReferencedFunctionLimitations = (
  discovery: GhidraThumbFunctionDiscovery | undefined,
  report?: GhidraThumbReferencedFunctionReport,
): readonly string[] =>
  discovery === undefined
    ? []
    : [
        ...((report ?? discovery).shared_returns === "contiguous-functions"
          ? [
              "Ghidra treats a jump past the start of another function as a call to a separate function. Where a compiler stored one function in two parts, the parts are listed as two functions.",
            ]
          : []),
        ...(report === undefined
          ? []
          : [
              `After Ghidra's analysis, REA adds a function where data or an instruction holds an odd (Thumb) code address, the code there decodes and no function covers it. It looks only between two functions that decoded code calls, or the entry. It added ${report.added}, and Ghidra can find more from those. REA leaves out the switch cases it recognizes, which are code addresses in a table right after the instruction that jumps through it${report.switch_targets === 0 ? "" : ` (${report.switch_targets} here)`}. An added start has no other proof, so a few can be wrong. A function that nothing decoded points to can still be missing, such as one whose address is in compressed data.${report.finished ? "" : " REA stopped at one of its limits, so there can be more."}`,
            ]),
      ];
