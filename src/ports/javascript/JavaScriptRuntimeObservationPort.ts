import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type {
  JavaScriptRuntimeObservation,
  JavaScriptRuntimeTargetList,
  ListJavaScriptRuntimeTargetsInput,
  ObserveJavaScriptRuntimeInput,
} from "../../domain/javascript/javascriptRuntimeObservation.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";

export interface JavaScriptRuntimeObservationPort {
  close?(): Promise<void>;
  identity(): ProviderIdentity;
  listTargets(
    input: ListJavaScriptRuntimeTargetsInput,
    options?: ExecutionOptions,
  ): Promise<Result<JavaScriptRuntimeTargetList, AnalysisError>>;
  observe(
    input: ObserveJavaScriptRuntimeInput,
    options?: ExecutionOptions,
  ): Promise<Result<JavaScriptRuntimeObservation, AnalysisError>>;
}
