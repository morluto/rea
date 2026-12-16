import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";
import type {
  InspectYaraMatchesInput,
  YaraImplementation,
  YaraMatches,
  YaraScanSettings,
} from "../../domain/yara/yaraMatches.js";

export interface YaraScanRequest {
  readonly input: InspectYaraMatchesInput;
  readonly settings: YaraScanSettings;
}

export interface YaraMatchesPort {
  readonly identity: ProviderIdentity;
  /** The Evidence provider of a report that `implementation` produced. */
  evidenceProvider(implementation: YaraImplementation): ProviderIdentity;
  close(): Promise<void>;
  inspect(
    request: YaraScanRequest,
    options?: ExecutionOptions,
  ): Promise<Result<YaraMatches, AnalysisError>>;
}
