import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  AutoitAutohotkeyReport,
  InspectAutoitAutohotkeyInput,
} from "../../domain/native/autoitAutohotkey.js";
import type { Result } from "../../domain/result.js";

/** Stable read of compiled AutoIt and AutoHotkey payloads, without execution. */
export interface AutoitAutohotkeyPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectAutoitAutohotkeyInput,
    options?: ExecutionOptions,
  ): Promise<Result<AutoitAutohotkeyReport, AnalysisError>>;
}
