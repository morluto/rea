import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  DelphiBinaryReport,
  InspectDelphiBinaryInput,
} from "../../domain/native/delphiBinary.js";
import type { Result } from "../../domain/result.js";

export interface DelphiBinaryPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectDelphiBinaryInput,
    options?: ExecutionOptions,
  ): Promise<Result<DelphiBinaryReport, AnalysisError>>;
}
