import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  ElectronFuseReport,
  InspectElectronFusesRequest,
} from "../../domain/electron/electronFuses.js";
import type { Result } from "../../domain/result.js";

export interface ElectronFusePort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectElectronFusesRequest,
    options?: ExecutionOptions,
  ): Promise<Result<ElectronFuseReport, AnalysisError>>;
}
