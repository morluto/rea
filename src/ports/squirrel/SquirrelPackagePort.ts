import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";
import type {
  InspectSquirrelPackageInput,
  SquirrelPackage,
} from "../../domain/squirrel/squirrelPackage.js";

export interface SquirrelPackagePort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectSquirrelPackageInput,
    options?: ExecutionOptions,
  ): Promise<Result<SquirrelPackage, AnalysisError>>;
}
