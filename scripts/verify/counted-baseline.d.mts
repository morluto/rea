export interface CountedBaselineDifference {
  readonly path: string;
  readonly count: number;
  readonly allowed: number;
}

export function compareCountedBaseline(
  counts: ReadonlyMap<string, number>,
  baseline: Readonly<Record<string, number>>,
  shrink: boolean,
): {
  readonly grown: CountedBaselineDifference[];
  readonly stale: CountedBaselineDifference[];
  readonly baseline: Record<string, number>;
  readonly lowered: boolean;
};

export function recordLoweredBaseline(
  baselines: Record<string, Record<string, number>>,
  key: string,
  compared: {
    readonly baseline: Record<string, number>;
    readonly lowered: boolean;
  },
): boolean;

export function serializeCountedBaseline(
  counts: Readonly<Record<string, number>>,
): string;

export function reconcileBaselineFile(
  text: string | undefined,
  counts: Readonly<Record<string, number>> | undefined,
  shrink: boolean,
):
  | { readonly action: "none" | "reject" | "delete" }
  | { readonly action: "write"; readonly text: string };
