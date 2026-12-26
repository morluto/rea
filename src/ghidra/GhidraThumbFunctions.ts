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

export const GHIDRA_THUMB_STEP_LIMITS = [
  "rounds",
  "code-addresses",
  "switch-tables",
  "switch-seconds",
] as const;

export interface GhidraThumbStepStop {
  readonly limit: (typeof GHIDRA_THUMB_STEP_LIMITS)[number];
  readonly value: number;
}

export interface GhidraThumbReferencedFunctionReport {
  readonly policy: typeof GHIDRA_THUMB_REFERENCED_FUNCTIONS;
  readonly shared_returns: GhidraSharedReturnHandling;
  readonly added: number;
  readonly switch_targets: number;
  readonly stopped_at?: GhidraThumbStepStop | undefined;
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

const NAME_MISSED_FUNCTIONS =
  "To add a function that you know of, list its address in a seed file and set REA_GHIDRA_SEED_FILE.";

const stopText = ({ limit, value }: GhidraThumbStepStop): string => {
  const text = `The step stopped early, so there can be more functions: `;
  switch (limit) {
    case "rounds":
      return `${text}it ran its ${value} rounds. ${NAME_MISSED_FUNCTIONS}`;
    case "code-addresses":
      return `${text}it looked at ${value} addresses, the most that it takes. ${NAME_MISSED_FUNCTIONS}`;
    case "switch-tables":
      return `${text}it looked at ${value} switch tables, the most that it takes. ${NAME_MISSED_FUNCTIONS}`;
    case "switch-seconds":
      return `${text}one switch table took longer than ${value} seconds. Raise "Analysis Decompiler Timeout (sec)" of the analyzer "Decompiler Switch Analysis" with REA_GHIDRA_ANALYZER_OPTIONS and open the file again.`;
  }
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
              `After Ghidra's analysis, REA adds a function where data or an instruction holds an odd (Thumb) code address, the code there decodes and no function covers it. It looks only between two functions that decoded code calls, or the entry. It added ${report.added}, and Ghidra can find more from those. REA leaves out the switch cases it recognizes, which are code addresses in a table right after the instruction that jumps through it${report.switch_targets === 0 ? "" : ` (${report.switch_targets} here)`}. An added start has no other proof, so a few can be wrong. A function that nothing decoded points to can still be missing, such as one whose address is in compressed data.${report.stopped_at === undefined ? "" : ` ${stopText(report.stopped_at)}`}`,
            ]),
      ];
