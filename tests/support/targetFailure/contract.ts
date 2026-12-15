import type {
  TargetFailureKind,
  TargetFailureRetryClass,
} from "../../../src/domain/targetFailure.js";

/**
 * The public target-failure contract, spelled out independently of the
 * projection table so a change to the table fails its tests. It matches
 * `docs/reference/target-failures.md`.
 */
export const TARGET_FAILURE_CONTRACT = {
  selection: {
    code: "invalid_request",
    category: "invalid_input",
    retry_class: "change_first",
  },
  unrecognized: {
    code: "unsupported_target",
    category: "unsupported_target",
    retry_class: "never",
  },
  unsupported: {
    code: "unsupported_target",
    category: "unsupported_target",
    retry_class: "never",
  },
  malformed: {
    code: "unsupported_target",
    category: "unsupported_target",
    retry_class: "never",
  },
  truncated: {
    code: "unsupported_target",
    category: "unsupported_target",
    retry_class: "never",
  },
  integrity: {
    code: "target_integrity_mismatch",
    category: "integrity_mismatch",
    retry_class: "never",
  },
  conflict: {
    code: "input_conflict",
    category: "invalid_input",
    retry_class: "change_first",
  },
  changed: {
    code: "artifact_changed",
    category: "integrity_mismatch",
    retry_class: "same_call",
  },
  access: {
    code: "access_denied",
    category: "unavailable",
    retry_class: "change_first",
  },
  io: {
    code: "host_io_failed",
    category: "execution_failure",
    retry_class: "never",
  },
} as const satisfies Record<
  TargetFailureKind,
  {
    readonly code: string;
    readonly category: string;
    readonly retry_class: TargetFailureRetryClass;
  }
>;
