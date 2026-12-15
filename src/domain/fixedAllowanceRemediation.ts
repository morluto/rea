/**
 * Recovery for a deterministic allowance. Host memory, worker limits, waiting,
 * and a different output channel do not raise it.
 */
export const FIXED_ALLOWANCE_KINDS = [
  "parser",
  "count",
  "bytes",
  "report",
  "output",
  "input",
  "capture",
  "live",
  "work",
] as const;
export type FixedAllowanceKind = (typeof FIXED_ALLOWANCE_KINDS)[number];

const unchangedRequest = "Repeating the unchanged request fails the same way.";

/** Name the fixed allowance and the recovery that cannot admit the same request. */
export const fixedAllowanceRemediation = (
  allowance: string,
  kind: FixedAllowanceKind,
): string => {
  switch (kind) {
    case "parser":
      return `${allowance} is a fixed allowance. Worker memory limits, inherited limits, and additional host memory do not raise it. Select another complete input within the allowance when that preserves the needed observation. ${unchangedRequest}`;
    case "count":
      return `${allowance} is a fixed count. Waiting for an active analysis to finish does not raise it. ${unchangedRequest}`;
    case "bytes":
      return `${allowance} is a fixed byte allowance. Waiting for an active analysis to finish does not raise it. ${unchangedRequest}`;
    case "report":
      return `${allowance} is a fixed report allowance. This refusal does not leave a completed report or Evidence record to retrieve, and complete CLI JSON does not raise it. ${unchangedRequest}`;
    case "output":
      return `${allowance} is a fixed output representation allowance. This refusal may leave a completed report or Evidence record to retrieve, and complete CLI JSON can stream the result without this allowance. ${unchangedRequest}`;
    case "input":
      return `Select a suitable complete artifact within ${allowance}. Increasing an evidence-reply file-size allowance does not admit this input. Do not truncate required bytes. ${unchangedRequest}`;
    case "capture":
      return `${allowance} is a fixed capture allowance. Worker memory limits, inherited limits, and additional host memory do not raise it. ${unchangedRequest}`;
    case "live":
      return `${allowance} is a fixed capture allowance. Worker memory limits, inherited limits, and additional host memory do not raise it. Capturing the same output exceeds the allowance again; live output may change between requests.`;
    case "work":
      return `${allowance} is a fixed work allowance. Worker CPU limits and additional CPU time do not raise it. Select another complete artifact within the allowance. ${unchangedRequest}`;
  }
};

/**
 * A named deterministic allowance (a fixed ceiling) and the recovery family it
 * belongs to. The optional facts let a caller act without parsing the name.
 */
export interface FixedAllowance {
  /** Display name, such as "The tshark JSON decoding allowance". */
  readonly name: string;
  readonly kind: FixedAllowanceKind;
  /** The ceiling's value, in `unit`. */
  readonly limit?: number;
  readonly unit?: string;
  /** A request change that stays within the ceiling, as one sentence. */
  readonly narrowing?: string;
}

/** Facts a fixed ceiling may carry beyond its name and recovery family. */
export type FixedCeilingFacts = Pick<
  FixedAllowance,
  "limit" | "unit" | "narrowing"
>;

/** Non-retryable options for a fixed allowance. Occupied capacity stays retryable. */
export const fixedAllowanceOptions = (
  allowance: string,
  kind: FixedAllowanceKind,
  facts: FixedCeilingFacts = {},
): { readonly retryable: false; readonly fixedAllowance: FixedAllowance } => ({
  retryable: false,
  fixedAllowance: { name: allowance, kind, ...facts },
});

/**
 * Name a fixed producer input allowance in bytes. Host and inherited limits
 * do not raise it, and this release has no runtime override.
 */
export const fixedProducerInputAllowance = (
  bytes: number,
  allowance: string,
): { readonly retryable: false; readonly fixedAllowance: FixedAllowance } =>
  fixedAllowanceOptions(allowance, "input", { limit: bytes, unit: "bytes" });
