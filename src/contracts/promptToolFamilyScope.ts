import { PROMPT_CONTRACTS, type PromptContract } from "./promptContracts.js";
import { toolFamilyId } from "./toolFamilies.js";
import { isToolFamilyAdvertised } from "./toolFamilyIds.js";

/** Required by discovery even before the runtime renders the prompt's admitted routes. */
export const requiredPromptTools = (contract: PromptContract): string[] =>
  contract.steps
    .filter((step) => step.availability !== "optional")
    .flatMap((step) => step.tools);

/**
 * Require core workflow tools and omit optional routes whose tools are disabled.
 * Consumers share this projected contract so discovery, rendering and catalog
 * identity agree. An absent selection preserves the complete inventory.
 */
export const promptsForToolFamilies = (
  selection: ReadonlySet<string> | undefined,
  contracts: readonly PromptContract[] = PROMPT_CONTRACTS,
): readonly PromptContract[] => {
  if (selection === undefined) return contracts;
  const advertises = (tool: string) =>
    isToolFamilyAdvertised(selection, toolFamilyId(tool));
  return contracts.flatMap((contract) => {
    if (!requiredPromptTools(contract).every(advertises)) return [];
    const steps = contract.steps.filter(
      (step) =>
        step.availability !== "optional" || step.tools.every(advertises),
    );
    return [{ ...contract, steps }];
  });
};
