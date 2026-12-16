import {
  occupiedHostCapacityConstraint,
  type AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";

const DESCRIPTOR_EXHAUSTION_CODES: ReadonlySet<string> = new Set([
  "EMFILE",
  "ENFILE",
]);

export const DESCRIPTOR_PRESSURE_REMEDIATION =
  "Close unused files or raise the open-file limit of the REA process, then retry; the request does not need to change.";

export const hostDescriptorPressure = (
  operation: string,
  cause: unknown,
  facts: Readonly<Record<string, JsonValue>> = {},
): AnalysisResourceConstraintError | undefined => {
  const code = systemCodeFromError(cause);
  if (code === undefined || !DESCRIPTOR_EXHAUSTION_CODES.has(code))
    return undefined;
  return occupiedHostCapacityConstraint(
    operation,
    `The host ran out of file descriptors (${code}): ${errorMessage(cause)}`,
    { ...facts, system_code: code },
    { cause, remediationAction: DESCRIPTOR_PRESSURE_REMEDIATION },
  );
};
