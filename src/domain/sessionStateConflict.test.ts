import { expect, it } from "vitest";

import { analysisErrorProjectionSchema } from "./analysisErrorProjectionSchema.js";
import { projectAnalysisError } from "./analysisErrorProjection.js";
import {
  bundleResourceExternalMutationConflict,
  bundleResourceLaneConflict,
  ghidraExternalMutationConflict,
  sessionStateConflictError,
  type SessionStateConflict,
} from "./sessionStateConflict.js";

const projected = (operation: string, conflict: SessionStateConflict) => {
  const result = projectAnalysisError(
    sessionStateConflictError(operation, conflict),
  );
  expect(analysisErrorProjectionSchema.parse(result)).toEqual(result);
  return result;
};

const expectConflict = (operation: string, conflict: SessionStateConflict) => {
  expect(projected(operation, conflict)).toMatchObject({
    code: "session_state_conflict",
    category: "unavailable",
    retryable: false,
    message: conflict.message,
    remediation: { action: conflict.remediation },
    details: {
      operation,
      lane: conflict.lane,
      reason: conflict.reason,
      related_operations: [...conflict.operations],
    },
  });
};

it("projects a bundle-resource lane refusal as a session-state conflict", () => {
  expectConflict("list_architectures", bundleResourceLaneConflict());
});

it("projects external-mutation session conflicts for both blocking lanes", () => {
  expectConflict(
    "execute_rizin_command",
    bundleResourceExternalMutationConflict(),
  );
  expectConflict("execute_rizin_command", ghidraExternalMutationConflict());
  expect(bundleResourceLaneConflict().remediation).toBe(
    bundleResourceExternalMutationConflict().remediation,
  );
  expect(ghidraExternalMutationConflict().remediation).toContain(
    "close_binary",
  );
  expect(ghidraExternalMutationConflict().remediation).toContain("open_binary");
});
