import type { JsonValue } from "./jsonValue.js";
import {
  currentAnalysisRefusalSpelling,
  type AnalysisRefusalSpelling,
} from "./analysisRefusalSpelling.js";

/**
 * The target-selection inputs a caller chose when opening a target, in the
 * `open_binary` field names the contract admits. They are caller choices, so
 * a recovery that names the same target again must carry them: reopening
 * without them falls back to header detection and can refuse the same bytes.
 * Empty when every fact was detected rather than selected.
 */
export type TargetSelectionInputs = Readonly<Record<string, JsonValue>>;

/** The inputs that reopen the selected target as it was analyzed. */
export interface ProviderAlternativeFacts {
  readonly operation: string;
  readonly providerId: string;
  readonly targetPath: string;
  readonly selection: TargetSelectionInputs;
}

/** `field "value"` clauses, in the field order the caller supplied them. */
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

/**
 * The recovery for an operation the selected provider cannot run here, when
 * another configured provider can. The owner supplies the facts; the
 * delivering adapter supplies the spelling, so the provider choice names the
 * request that adapter can actually send (MCP's `open_binary` argument, the
 * CLI's option), and the selected target inputs ride along so the reopened
 * target is the one that was refused.
 */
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
