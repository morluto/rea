import type { AnalysisOperation } from "./AnalysisProvider.js";

export const BUNDLE_NATIVE_RESOURCE_OPERATIONS = new Set<AnalysisOperation>([
  "inspect_plist",
]);

export const BUNDLE_ARTIFACT_RESOURCE_OPERATIONS = new Set<AnalysisOperation>([
  "decode_interface_builder",
  "inspect_asset_catalog",
  "inspect_keyed_archive",
]);

export const BUNDLE_RESOURCE_OPERATIONS = new Set<AnalysisOperation>([
  ...BUNDLE_NATIVE_RESOURCE_OPERATIONS,
  ...BUNDLE_ARTIFACT_RESOURCE_OPERATIONS,
]);

export const isBundleResourceOperation = (name: string): boolean => {
  for (const operation of BUNDLE_RESOURCE_OPERATIONS)
    if (operation === name) return true;
  return false;
};
