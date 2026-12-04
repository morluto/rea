import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  DelphiBinaryReport,
  InspectDelphiBinaryInput,
} from "../../domain/native/delphiBinary.js";
import type { Result } from "../../domain/result.js";

/** Stable read of Delphi and C++Builder RTTI, VMTs and forms, without execution. */
export interface DelphiBinaryPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectDelphiBinaryInput,
    options?: ExecutionOptions,
  ): Promise<Result<DelphiBinaryReport, AnalysisError>>;
}
