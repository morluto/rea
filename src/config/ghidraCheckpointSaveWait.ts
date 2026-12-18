import { createLaunchDurationParser } from "./launchDuration.js";

import type { AnalysisControlLimit } from "../domain/analysisSettings.js";
import type { ConfigurationSettingIssue } from "../domain/configurationErrors.js";

export const GHIDRA_CHECKPOINT_SAVE_WAIT_SETTING =
  "REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS";

export const GHIDRA_CHECKPOINT_SAVE_POLL_MS = 50;

export const DEFAULT_GHIDRA_CHECKPOINT_SAVE_WAIT_MS = 30_000;

/** @alias */
export const MINIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS =
  GHIDRA_CHECKPOINT_SAVE_POLL_MS;

export const MAXIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS = 600_000;

export interface GhidraCheckpointSaveWait {
  readonly waitMs: number;
  readonly source: "default" | "setting";
}

export const DEFAULT_GHIDRA_CHECKPOINT_SAVE_WAIT: GhidraCheckpointSaveWait = {
  waitMs: DEFAULT_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
  source: "default",
};

export const parseGhidraCheckpointSaveWait =
  createLaunchDurationParser<GhidraCheckpointSaveWait>(
    GHIDRA_CHECKPOINT_SAVE_WAIT_SETTING,
    MINIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
    MAXIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
    DEFAULT_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
    DEFAULT_GHIDRA_CHECKPOINT_SAVE_WAIT,
    (waitMs) => ({ waitMs, source: "setting" }),
  );

export const inspectGhidraCheckpointSaveWait = (
  environment: Readonly<Record<string, string | undefined>>,
  unresolvedSettings: ReadonlySet<string> = new Set(),
): readonly ConfigurationSettingIssue[] => {
  if (unresolvedSettings.has(GHIDRA_CHECKPOINT_SAVE_WAIT_SETTING)) return [];
  const parsed = parseGhidraCheckpointSaveWait(
    environment.REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
  );
  return parsed.ok ? [] : parsed.error.settings;
};

export const ghidraCheckpointSaveWaitLimit = (
  wait: GhidraCheckpointSaveWait,
): AnalysisControlLimit => ({
  control_kind: "environment",
  environment: GHIDRA_CHECKPOINT_SAVE_WAIT_SETTING,
  effective_value: wait.waitMs,
  unit: "ms",
  minimum: MINIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
  maximum: MAXIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
  default_value: DEFAULT_GHIDRA_CHECKPOINT_SAVE_WAIT_MS,
  applies_at: "next_startup",
});

export const ghidraCheckpointSaveWaitFacts = (
  wait: GhidraCheckpointSaveWait,
): string =>
  `${GHIDRA_CHECKPOINT_SAVE_WAIT_SETTING} is ${String(wait.waitMs)} ms (source ${wait.source === "setting" ? "launch environment" : "default"}; default ${String(DEFAULT_GHIDRA_CHECKPOINT_SAVE_WAIT_MS)}, floor ${String(MINIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS)}, maximum ${String(MAXIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS)})`;

export const ghidraCheckpointSaveWaitRecovery = (
  wait: GhidraCheckpointSaveWait,
): string =>
  `Wait for that session's save to finish, then repeat this call unchanged. If that save changes the checkpoint first, the repeated call reports that this session's checkpoint was superseded and names the next step, normally reopening the target. This session waited its whole save wait: ${ghidraCheckpointSaveWaitFacts(wait)}. ${
    wait.waitMs < MAXIMUM_GHIDRA_CHECKPOINT_SAVE_WAIT_MS
      ? `To wait longer within one call, set ${GHIDRA_CHECKPOINT_SAVE_WAIT_SETTING} in the environment that starts REA and restart REA`
      : `${GHIDRA_CHECKPOINT_SAVE_WAIT_SETTING} is already at its maximum`
  }; update_analysis_settings does not change it, and it does not shorten the other session's save. Raising it cannot make an MCP client wait longer: that client's own request deadline is separate and unknown to REA, so keep the wait below it.`;
