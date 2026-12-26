import { basename, join } from "node:path";

import { AnalysisArtifactChangedError } from "../domain/analysisErrorCore.js";
import type { TargetFunctionBounds } from "../domain/functionBounds.js";
import type { KunaInventoryBounds } from "./KunaProjectFiles.js";

const FIRST_VERSION = { major: 1, minor: 1021 } as const;
const COPY_NAME = "function-bounds";

export const KUNA_FUNCTION_BOUNDS_VERSION = `${String(FIRST_VERSION.major)}.${String(FIRST_VERSION.minor)}`;

export type KunaBoundsUse = "map" | "declare";

export const kunaAcceptsFunctionBounds = (version: string): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return (
    major > FIRST_VERSION.major ||
    (major === FIRST_VERSION.major && minor >= FIRST_VERSION.minor)
  );
};

export const kunaFunctionBoundsCopy = (
  directory: string,
  targetPath: string,
): string =>
  join(
    directory,
    basename(targetPath) === COPY_NAME ? `${COPY_NAME}-map` : COPY_NAME,
  );

export const kunaFunctionBoundsArguments = (
  bounds: TargetFunctionBounds | undefined,
  copy: string,
  use: KunaBoundsUse,
): readonly string[] => {
  if (bounds === undefined) return [];
  if (use === "declare") return ["--define-function", `@${copy}`];
  return [
    "--boundaries",
    `@${copy}`,
    ...(bounds.only ? ["--strict-boundaries"] : []),
  ];
};

export const kunaFunctionBoundsParameter = (bounds: TargetFunctionBounds) => ({
  sha256: bounds.sha256,
  only: bounds.only,
});

export const kunaFunctionBoundsChanged = (
  operation: string,
  bounds: TargetFunctionBounds,
): AnalysisArtifactChangedError =>
  new AnalysisArtifactChangedError(
    operation,
    bounds.path,
    "the function map no longer matches the digest recorded when the target was opened",
  );

export const kunaFunctionBoundsSource = (
  bounds: TargetFunctionBounds,
  counts: KunaInventoryBounds | null,
) => ({
  path: bounds.path,
  ...kunaFunctionBoundsParameter(bounds),
  listed: counts?.ranges ?? null,
  discovered_outside: counts?.unlisted ?? null,
  discovered_inside_dropped: counts?.droppedInside ?? null,
});

export const kunaFunctionBoundsLimitation = (
  bounds: TargetFunctionBounds,
  counts: KunaInventoryBounds | null,
): string =>
  counts === null
    ? "Function bounds come from the caller's map; Kuna did not report how many entries it discovered itself."
    : `Function bounds come from the caller's map: ${String(counts.ranges)} listed. Kuna discovered ${String(counts.unlisted)} more outside the map, which are ${bounds.only ? "left out" : "included"}, and dropped ${String(counts.droppedInside)} starts inside it.`;

export const KUNA_XREF_BOUNDS_LIMITATION =
  "Kuna's reference scan does not take the caller's function map; it walks the code from Kuna's own function starts.";
