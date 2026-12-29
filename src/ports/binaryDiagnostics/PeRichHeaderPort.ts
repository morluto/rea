import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectPeRichHeaderInput,
  PeRichHeader,
} from "../../domain/native/peRichHeader.js";
import type { Result } from "../../domain/result.js";

export interface PeRichHeaderPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectPeRichHeaderInput,
    options?: ExecutionOptions,
  ): Promise<Result<PeRichHeader, AnalysisError>>;
}
