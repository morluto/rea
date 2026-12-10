import { createLaunchDurationParser } from "./launchDuration.js";

import type { ConfigurationSettingIssue } from "../domain/configurationErrors.js";

export const GHIDRA_CANCEL_GRACE_SETTING = "REA_GHIDRA_CANCEL_GRACE_MS";

/**
 * Grace applied when `REA_GHIDRA_CANCEL_GRACE_MS` is unset. Ghidra stops a
 * decompilation by disposing its native decompiler process; with real Ghidra
 * 12.2 the next request was served 4-19 ms after the cancel. Two seconds
 * absorbs a loaded host while staying well below the cost of the restart it
 * avoids.
 */
export const DEFAULT_GHIDRA_CANCEL_GRACE_MS = 2_000;

/**
 * About five times the slowest acknowledgement measured with real Ghidra
 * 12.2 (19 ms). A shorter grace closes sessions that would have answered.
 */
export const MINIMUM_GHIDRA_CANCEL_GRACE_MS = 100;

/**
 * One minute. While the grace runs, the cancelled call has not returned and
 * every request queued behind it waits, so a stuck bridge delays all of them
 * by the whole grace. One minute is the default tool-call deadline of the
 * pinned MCP client SDK: past it, a default client has stopped waiting for
 * those queued calls, so a longer grace keeps nothing it still wants.
 */
export const MAXIMUM_GHIDRA_CANCEL_GRACE_MS = 60_000;

/** The grace one session applies, and whether the launch environment chose it. */
export interface GhidraCancelGrace {
  readonly graceMs: number;
  readonly source: "default" | "setting";
}

export const DEFAULT_GHIDRA_CANCEL_GRACE: GhidraCancelGrace = {
  graceMs: DEFAULT_GHIDRA_CANCEL_GRACE_MS,
  source: "default",
};

/** Parse the launch value; an invalid value is refused, never replaced by the default. */
export const parseGhidraCancelGrace =
  createLaunchDurationParser<GhidraCancelGrace>(
    GHIDRA_CANCEL_GRACE_SETTING,
    MINIMUM_GHIDRA_CANCEL_GRACE_MS,
    MAXIMUM_GHIDRA_CANCEL_GRACE_MS,
    DEFAULT_GHIDRA_CANCEL_GRACE_MS,
    DEFAULT_GHIDRA_CANCEL_GRACE,
    (graceMs) => ({ graceMs, source: "setting" }),
  );

/** Report an invalid launch value to doctor and registration validation. */
export const inspectGhidraCancelGrace = (
  environment: Readonly<Record<string, string | undefined>>,
  unresolvedSettings: ReadonlySet<string> = new Set(),
): readonly ConfigurationSettingIssue[] => {
  if (unresolvedSettings.has(GHIDRA_CANCEL_GRACE_SETTING)) return [];
  const parsed = parseGhidraCancelGrace(environment.REA_GHIDRA_CANCEL_GRACE_MS);
  return parsed.ok ? [] : parsed.error.settings;
};

/** The control, effective value, source and range, as one clause. */
export const ghidraCancelGraceFacts = (grace: GhidraCancelGrace): string =>
  `${GHIDRA_CANCEL_GRACE_SETTING} is ${String(grace.graceMs)} ms (source ${grace.source === "setting" ? "launch environment" : "default"}; default ${String(DEFAULT_GHIDRA_CANCEL_GRACE_MS)}, floor ${String(MINIMUM_GHIDRA_CANCEL_GRACE_MS)}, maximum ${String(MAXIMUM_GHIDRA_CANCEL_GRACE_MS)})`;
