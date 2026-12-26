import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { InspectPdbInput, Pdb } from "../../domain/native/pdb.js";
import type { Result } from "../../domain/result.js";

export interface PdbPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectPdbInput,
    options?: ExecutionOptions,
  ): Promise<Result<Pdb, AnalysisError>>;
}
