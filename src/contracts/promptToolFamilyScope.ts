import { PROMPT_CONTRACTS, type PromptContract } from "./promptContracts.js";
import { toolFamilyId } from "./toolFamilies.js";
import { isToolFamilyAdvertised } from "./toolFamilyIds.js";

export const requiredPromptTools = (contract: PromptContract): string[] =>
  contract.steps
    .filter((step) => step.availability !== "optional")
    .flatMap((step) => step.tools);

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
