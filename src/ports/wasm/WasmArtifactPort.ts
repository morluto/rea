import type {
  AnalysisExecution,
  ExecutionOptions,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { InspectWasmArtifactInput } from "../../domain/wasm/wasmArtifact.js";
import type { EvidenceSubjectTarget } from "../../domain/evidence.js";
import type { Result } from "../../domain/result.js";

export type WasmArtifactExecution = Omit<AnalysisExecution, "subject"> & {
  readonly subject: EvidenceSubjectTarget & { readonly format: "file" };
};

export interface WasmArtifactExecutionOptions extends ExecutionOptions {
  readonly commandTimeoutMs?: number;
  readonly commandTimeoutSource?: "default" | "runtime" | "request" | undefined;
}

export interface WasmArtifactPort {
  close(): Promise<void>;
  inspect(
    input: InspectWasmArtifactInput,
    options?: WasmArtifactExecutionOptions,
  ): Promise<Result<WasmArtifactExecution, AnalysisError>>;
}
