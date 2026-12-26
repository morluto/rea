import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectProvisioningProfileInput,
  ProvisioningProfileReport,
} from "../../domain/apple/provisioningProfile.js";
import type { Result } from "../../domain/result.js";

export interface ProvisioningBundleSelection {
  readonly path: string;
  readonly platform: "macos" | "other";
  readonly executable: string;
  readonly profile: string | null;
}

export interface ProvisioningProfilePort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectProvisioningProfileInput,
    bundle: ProvisioningBundleSelection | undefined,
    options?: ExecutionOptions,
  ): Promise<Result<ProvisioningProfileReport, AnalysisError>>;
}
