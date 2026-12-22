import { AnalysisCapabilityUnavailableError } from "./analysisErrorCore.js";
import {
  artifactTargetSelectedPath,
  type BinaryTarget,
} from "./binaryTargetTypes.js";
import {
  targetSelectionInputs,
  type TargetSelectionInputs,
} from "./targetSelectionInputs.js";
import {
  currentAnalysisRefusalSpelling,
  type AnalysisRefusalSpelling,
} from "./analysisRefusalSpelling.js";

export interface ProviderAlternativeFacts {
  readonly operation: string;
  readonly providerId: string;
  readonly targetPath: string;
  readonly selection: TargetSelectionInputs;
}

const selectionClause = (
  selection: TargetSelectionInputs,
  spelling: AnalysisRefusalSpelling,
): string =>
  Object.entries(selection)
    .map(
      ([field, value]) =>
        `${spelling.control(field, "open_binary")} ${JSON.stringify(value)}`,
    )
    .join(" and ");

export const providerAlternativeRemediation = (
  facts: ProviderAlternativeFacts,
): string => {
  const spelling = currentAnalysisRefusalSpelling();
  const provider =
    spelling.providerSelection?.(facts.providerId) ??
    `provider ${JSON.stringify(facts.providerId)}`;
  const selected = selectionClause(facts.selection, spelling);
  const target = JSON.stringify(facts.targetPath);
  return `Open the same target with ${provider}, which declares this operation available for it: ${selected === "" ? `select path ${target}` : `select path ${target} together with ${selected}`}, then retry ${spelling.call(facts.operation)}. Switching providers starts a separate analysis and discards session edits on the current one; retained Evidence is unaffected.`;
};

type EspAppTarget = Extract<BinaryTarget, { format: "esp-app-program" }>;

const espAppProgramProviderRecovery = (target: EspAppTarget) => {
  const selection = targetSelectionInputs(target);
  const spelling = currentAnalysisRefusalSpelling();
  const provider =
    spelling.providerSelection?.("ghidra") ?? 'provider "ghidra"';
  const path = JSON.stringify(artifactTargetSelectedPath(target));
  const selected = selectionClause(selection, spelling);
  return {
    reason: "ESP app program analysis requires Ghidra.",
    remediation: `Reopen path ${path} using ${provider} and keep ${selected}.`,
    diagnostics: {
      target_kind: target.kind,
      target_format: target.format,
      architecture: target.architecture,
      selection,
    },
  };
};

export const espAppProgramProviderSupport = (target: EspAppTarget) => {
  const { reason, remediation, diagnostics } =
    espAppProgramProviderRecovery(target);
  return {
    status: "unsupported",
    code: "target_format_unsupported",
    reason: `${reason} ${remediation}`,
    diagnostics,
  } as const;
};

export const espAppProgramProviderProfileError = (
  target: EspAppTarget,
  providerId: string,
) => {
  const { reason, remediation, diagnostics } =
    espAppProgramProviderRecovery(target);
  return new AnalysisCapabilityUnavailableError(
    providerId,
    "resolve_analysis_profile",
    reason,
    { remediationAction: remediation, retry: "change_first", diagnostics },
  );
};

export const espFlashProgramRecovery = (): string => {
  const spelling = currentAnalysisRefusalSpelling();
  const provider =
    spelling.providerSelection?.("ghidra") ?? 'provider "ghidra"';
  const control = (field: string) => spelling.control(field, "open_binary");
  return `This ESP flash image was opened as a set of partitions. To analyze an ESP32-C3, C6 or H2 app, reopen the original file using ${provider}, ${control("format")} "esp-app-program", the app partition's ${control("occurrence_id")}, its declared ${control("chip")}, and the same ${control("flash_offset")} and ${control("partition_table_offset")} if you set them. To list the apps, their chips and occurrence IDs, give ${spelling.call("inspect_artifact")} the path of the original file.`;
};
