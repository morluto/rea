import { toolContractEntry } from "./toolContracts.js";

/**
 * Appended to an advertised description when the handler dispatches through
 * the open target. Compact input schemas drop field descriptions, including
 * the `document` note that names `open_binary`, so the prerequisite has to
 * live on the tool description a client lists.
 */
export const ACTIVE_TARGET_PREREQUISITE =
  "Acts on the open target. Call open_binary with its local path to open one.";

/**
 * Read the flag from a catalog member. Not every const contract object
 * declares the optional property, so a direct read is not type-safe.
 */
export const contractRequiresActiveTarget = (contract: object): boolean =>
  "requiresActiveTarget" in contract && contract.requiresActiveTarget === true;

/** Keep the canonical contract description and add the prerequisite only for clients. */
export const withActiveTargetPrerequisite = (
  description: string,
  requiresActiveTarget: boolean,
): string =>
  requiresActiveTarget
    ? `${description}\n\n${ACTIVE_TARGET_PREREQUISITE}`
    : description;

/** Whether a failed call of this operation should point at `open_binary` while no target is open. */
export const operationRequiresActiveTarget = (operation: string): boolean => {
  const contract = toolContractEntry(operation)?.contract;
  return contract !== undefined && contractRequiresActiveTarget(contract);
};
