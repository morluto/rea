import type { RequestAnalysisPort } from "../ports/AnalysisProvider.js";
import type { JvmRequest } from "../domain/jvm/jvmAnalysis.js";
import { VineflowerProvider } from "../jvm/VineflowerProvider.js";

export const createJvmAnalysisProvider = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): RequestAnalysisPort<JvmRequest> => new VineflowerProvider({ environment });
