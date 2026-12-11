import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { ManagedFeatureInventoryPort } from "../../ports/managed/ManagedFeatureInventoryPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  inventoryManagedFeaturesInputSchema,
  managedFeatureInventorySchema,
} from "../../domain/managed/managedFeatureInventory.js";
import type { Result } from "../../domain/result.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import { executeArtifactInspection } from "../ArtifactInspectionExecution.js";

const OPERATION = "inventory_managed_features";

/** Shared caller validation, output parsing and Evidence provenance for CLI and MCP. */
export class ManagedFeatureInventoryService {
  constructor(readonly provider: ManagedFeatureInventoryPort) {}

  close(): Promise<void> {
    return this.provider.close();
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inventoryManagedFeaturesInputSchema,
        outputSchema: managedFeatureInventorySchema,
        provider: this.provider,
        invalidOutputMessage:
          "Managed feature inventory provider returned malformed output or changed artifact identity.",
        toParameters: (input) => input,
        validateReport: (report, parameters) =>
          report.artifact.path === parameters.path &&
          report.enums.reduce(
            (total, { members }) => total + members.length,
            0,
          ) +
            report.enum_arguments.length +
            report.guid_literals.length <=
            parameters.max_entries,
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(value, identity, OPERATION, parameters),
      },
      rawInput,
      options,
    );
  }
}
