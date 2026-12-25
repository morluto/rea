import type {
  InspectPrivacyManifestsInput,
  PrivacyManifestReport,
} from "../../domain/apple/privacyManifestReport.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";

export interface PrivacyManifestPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectPrivacyManifestsInput,
    options?: ExecutionOptions,
  ): Promise<Result<PrivacyManifestReport, AnalysisError>>;
}
