import type { ProviderFailureStage } from "../domain/providerOperationHealth.js";

export const hopperOperationStage = (
  operation: string,
): ProviderFailureStage => {
  if (operation === "health") return "connection";
  return operation === "procedure_pseudo_code" ? "decompilation" : "analysis";
};
