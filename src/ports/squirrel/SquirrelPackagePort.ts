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

/** Stable reads of Squirrel.Windows installers, packages and RELEASES files; nothing is run. */
export interface SquirrelPackagePort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectSquirrelPackageInput,
    options?: ExecutionOptions,
  ): Promise<Result<SquirrelPackage, AnalysisError>>;
}
