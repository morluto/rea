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

export interface VisualBasicPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectVisualBasicInput,
    options?: ExecutionOptions,
  ): Promise<Result<VisualBasicReport, AnalysisError>>;
}
