import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  MapSoliditySourceInput,
  SoliditySourceMapReport,
} from "../../domain/evm/soliditySourceMapInspection.js";
import type { Result } from "../../domain/result.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";

export interface SoliditySourceMapPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: MapSoliditySourceInput,
    options?: ExecutionOptions,
  ): Promise<Result<SoliditySourceMapReport, AnalysisError>>;
}
