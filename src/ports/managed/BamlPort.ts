import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  BamlDocument,
  InspectBamlInput,
} from "../../domain/managed/baml.js";
import type { Result } from "../../domain/result.js";

export interface BamlPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectBamlInput,
    options?: ExecutionOptions,
  ): Promise<Result<BamlDocument, AnalysisError>>;
}
