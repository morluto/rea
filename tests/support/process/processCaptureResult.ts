import { toolContract } from "../../../src/contracts/toolContracts.js";
import type { ProcessCapture } from "../../../src/domain/process/processCaptureParsing.js";

/** Parse the tool's capture Evidence and require a completed result. */
export const processCaptureResult = (value: unknown): ProcessCapture => {
  const normalized = toolContract(
    "capture_process_scenario",
  ).outputSchema.parse(value).normalized_result;
  if ("status" in normalized && normalized.status === "planned")
    throw new Error("expected process capture output");
  return normalized as ProcessCapture;
};
