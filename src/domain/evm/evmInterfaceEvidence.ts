import type { AnalysisObservation } from "../analysisObservation.js";
import { createEvidence, type EvidenceSubjectTarget } from "../evidence.js";
import type { InspectEvmInterfaceInput } from "./evmInterface.js";

interface EvmInterfaceObservation extends Pick<
  AnalysisObservation,
  "provider" | "result" | "rawResult" | "locations" | "limitations"
> {
  readonly subject: EvidenceSubjectTarget & { readonly format: "file" };
}

export const evmInterfaceEvidence = (
  input: InspectEvmInterfaceInput,
  execution: EvmInterfaceObservation,
) =>
  createEvidence(execution.subject, execution.provider, {
    operation: "inspect_evm_interface",
    parameters: {
      path: input.path,
      encoding: input.encoding,
      ...(input.compiler_selection === undefined
        ? {}
        : { compiler_selection: input.compiler_selection }),
      ...(input.producer_limits === undefined
        ? {}
        : { producer_limits: input.producer_limits }),
      ...(input.timeout_ms === undefined
        ? {}
        : { timeout_ms: input.timeout_ms }),
    },
    result: execution.result,
    ...(execution.rawResult === null ? {} : { rawResult: execution.rawResult }),
    confidence: "inferred",
    locations: execution.locations,
    limitations: execution.limitations,
  });
