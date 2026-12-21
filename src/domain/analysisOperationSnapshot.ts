import { AsyncLocalStorage } from "node:async_hooks";
import type {
  AnalysisSettingValues,
  AnalysisSettingsSnapshot,
} from "./analysisSettings.js";

const snapshots = new AsyncLocalStorage<AnalysisSettingsSnapshot>();

export const runWithAnalysisOperationSnapshot = <Value>(
  snapshot: AnalysisSettingsSnapshot,
  operation: () => Value,
): Value => snapshots.run(snapshot, operation);

export const currentAnalysisOperationSnapshot = ():
  | AnalysisSettingsSnapshot
  | undefined => snapshots.getStore();

export const currentAnalysisSettingOverride = <
  Setting extends keyof AnalysisSettingValues,
>(
  setting: Setting,
): AnalysisSettingValues[Setting] | undefined =>
  currentAnalysisOperationSnapshot()?.overrides[setting];
