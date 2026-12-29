import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { SESSION_TOOL_CONTRACTS } from "../../../src/contracts/sessionToolContracts.js";
import type { ProcessCapture } from "../../../src/domain/process/processCaptureParsing.js";

export const captureOutput = contractNamed(
  SESSION_TOOL_CONTRACTS,
  "capture_process_scenario",
).outputSchema;

export const processCaptureResult = (value: unknown): ProcessCapture => {
  const normalized = captureOutput.parse(value).normalized_result;
  if ("status" in normalized && normalized.status === "planned")
    throw new Error("expected process capture output");
  return normalized as ProcessCapture;
};
