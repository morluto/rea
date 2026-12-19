import type { ExecutionOptions } from "../AnalysisProvider.js";
import type {
  DesktopApplication,
  InspectDesktopApplicationInput,
} from "../../domain/desktopApplication.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Result } from "../../domain/result.js";

export interface DesktopApplicationPort {
  inspect(
    input: InspectDesktopApplicationInput,
    options?: ExecutionOptions,
  ): Promise<Result<DesktopApplication, AnalysisError>>;
  close(): Promise<void>;
}
