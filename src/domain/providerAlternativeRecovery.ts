import type { JsonValue } from "./jsonValue.js";
import {
  currentAnalysisRefusalSpelling,
  type AnalysisRefusalSpelling,
} from "./analysisRefusalSpelling.js";

export type TargetSelectionInputs = Readonly<Record<string, JsonValue>>;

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

export const intelHexProgramRecovery = (): string => {
  const spelling = currentAnalysisRefusalSpelling();
  const provider =
    spelling.providerSelection?.("ghidra") ?? 'provider "ghidra"';
  const control = (field: string) => spelling.control(field, "open_binary");
  return `This Intel HEX file was opened as a set of address regions. If it holds an ARM Cortex-M program, reopen the original file using ${provider}, ${control("format")} "intel-hex-program", ${control("architecture")} "arm", the chip's ${control("architecture_variant")} and the program's ${control("vector_table_address")}. To list the regions and find the vector table, give ${spelling.call("inspect_artifact")} the path of the original file.`;
};
