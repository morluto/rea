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

export const ghidraThumbReferencedFunctionFailure = (
  discovery: GhidraThumbFunctionDiscovery | undefined,
  report: GhidraThumbReferencedFunctionReport | undefined,
  callerSetAnalyzers: boolean,
): string | undefined => {
  if (discovery === undefined)
    return report === undefined
      ? undefined
      : "The Ghidra session reported a Thumb function step that the profile did not commit.";
  if (report === undefined)
    return `The Ghidra session did not report the committed Thumb function step ${discovery.policy}, so REA cannot tell whether the function list is complete.`;
  return callerSetAnalyzers ||
    report.shared_returns === discovery.shared_returns
    ? undefined
    : `The Ghidra session handled jumps between functions as ${report.shared_returns}, not as the committed ${discovery.shared_returns}.`;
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
              `After Ghidra's analysis, REA adds a function where data or an instruction holds an odd (Thumb) code address, the code there decodes and no function covers it. It looks only between functions that decoded code calls. It added ${report.added}, and Ghidra can find more from those. REA leaves out switch cases, which are code addresses in a table right after the instruction that jumps through it${report.switch_targets === 0 ? "" : ` (${report.switch_targets} here)`}. An added start has no other proof, so a few can be wrong. A function that nothing decoded points to can still be missing, such as one whose address is in compressed data.${report.finished ? "" : " REA stopped before it had looked at every pointer, so there can be more."}`,
            ]),
      ];
