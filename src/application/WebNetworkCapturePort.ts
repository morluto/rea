import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Result } from "../domain/result.js";
import type {
  InspectWebNetworkCaptureInput,
  WebNetworkCapture,
} from "../domain/webNetworkCapture.js";

export interface WebNetworkCapturePort {
  inspect(
    input: InspectWebNetworkCaptureInput,
    options?: ExecutionOptions,
  ): Promise<Result<WebNetworkCapture, AnalysisError>>;
  close?(): Promise<void>;
}
