import {
  AnalysisError,
  type AnalysisErrorOptions,
} from "./analysisErrorBase.js";

/** A lane that must be left before the refused operation can run. */
export type SessionStateLane = "bundle-resources" | "ghidra";

const RECOVERY_OPERATIONS = ["close_binary", "open_binary"] as const;

/**
 * The session-state decision shared by tool admission and `binary_session`.
 * The remediation names the blocking lane and the next tools.
 */
export interface SessionStateConflict {
  readonly lane: SessionStateLane;
  readonly reason: string;
  readonly message: string;
  readonly remediation: string;
  readonly operations: typeof RECOVERY_OPERATIONS;
}

const BUNDLE_RESOURCE_REMEDIATION =
  "The active session is the bundle-resources lane. Call close_binary, then open_binary on an executable analysis target.";

const GHIDRA_EXTERNAL_MUTATION_REMEDIATION =
  "The active session is the ghidra lane. Call close_binary, then open_binary on the executable after the mutation's effects settle.";

/** Active-target work while the session only has app resource access. */
export const bundleResourceLaneConflict = (): SessionStateConflict => ({
  lane: "bundle-resources",
  reason:
    "This operation requires an executable analysis target; the active session contains only app resource access.",
  message:
    "The active session is the bundle-resources lane and cannot run this operation.",
  remediation: BUNDLE_RESOURCE_REMEDIATION,
  operations: RECOVERY_OPERATIONS,
});

/**
 * External mutation while a bundle-resource session is active. The same call
 * is admitted when no session is open; this lane is what blocks it.
 */
export const bundleResourceExternalMutationConflict =
  (): SessionStateConflict => ({
    lane: "bundle-resources",
    reason: "The active bundle-resources session blocks external mutation.",
    message:
      "The active session is the bundle-resources lane and blocks this external mutation.",
    remediation: BUNDLE_RESOURCE_REMEDIATION,
    operations: RECOVERY_OPERATIONS,
  });

/**
 * External mutation while Ghidra is the bound engine. Another open would
 * discard its ephemeral analysis edits, so the caller closes it first.
 */
export const ghidraExternalMutationConflict = (): SessionStateConflict => ({
  lane: "ghidra",
  reason:
    "The active ghidra session blocks this external mutation; another open would discard its ephemeral analysis edits.",
  message:
    "The active session is the ghidra lane and blocks this external mutation.",
  remediation: GHIDRA_EXTERNAL_MUTATION_REMEDIATION,
  operations: RECOVERY_OPERATIONS,
});

/** The active session lane blocks the operation until the caller changes it. */
export class AnalysisSessionStateError extends AnalysisError {
  readonly _tag = "AnalysisSessionStateError";
  override readonly userMessage: string;
  readonly remediationAction: string;

  constructor(
    readonly operation: string,
    readonly lane: SessionStateLane,
    readonly reason: string,
    options: AnalysisErrorOptions & {
      readonly userMessage: string;
      readonly remediationAction: string;
    },
  ) {
    super(`Session state blocks ${operation}: ${options.userMessage}`, options);
    this.userMessage = options.userMessage;
    this.remediationAction = options.remediationAction;
  }
}

/** Build the refusal both admission and discovery describe. */
export const sessionStateConflictError = (
  operation: string,
  conflict: SessionStateConflict,
): AnalysisSessionStateError =>
  new AnalysisSessionStateError(operation, conflict.lane, conflict.reason, {
    userMessage: conflict.message,
    remediationAction: conflict.remediation,
    related: { operations: conflict.operations },
  });
