import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectVisualBasicInput,
  VisualBasicReport,
} from "../../domain/native/visualBasic.js";
import type { Result } from "../../domain/result.js";

/** Stable read of VB5/VB6 image structures, without execution. */
export interface VisualBasicPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectVisualBasicInput,
    options?: ExecutionOptions,
  ): Promise<Result<VisualBasicReport, AnalysisError>>;
}
