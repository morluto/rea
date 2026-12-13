import {
  AnalysisError,
  type AnalysisErrorOptions,
} from "./analysisErrorBase.js";
import type { LoadSelectionIssue } from "./rawBinary.js";

/** One rejected configuration setting and the constraint it failed. */
export interface ConfigurationSettingIssue {
  readonly setting: string;
  readonly constraint: string;
  /** Whether `update_analysis_settings` can change this setting, when the producer owns that fact. */
  readonly update_mode?: "runtime" | "restart";
  /** Whether a known accepted configuration is waiting for restart, when observed. */
  readonly pending_restart?: boolean;
}

/** Rejected settings retained for diagnostics; their values are not. */
export interface ConfigurationErrorOptions extends AnalysisErrorOptions {
  readonly settings?: readonly ConfigurationSettingIssue[];
  /** Producer-owned recovery when this setting can be repaired in a running session. */
  readonly remediationAction?: string;
  /** Caller-facing outcome. The generic doctor sentence is used when this is absent. */
  readonly userMessage?: string;
}

/** Runtime configuration could not be parsed safely. */
export class ConfigurationError extends AnalysisError {
  readonly _tag = "ConfigurationError";
  readonly settings: readonly ConfigurationSettingIssue[];
  readonly remediationAction: string | undefined;
  override readonly userMessage: string | undefined;
  constructor(message: string, options?: ConfigurationErrorOptions) {
    super(message, options);
    this.remediationAction = options?.remediationAction;
    this.userMessage = options?.userMessage;
    this.settings = (options?.settings ?? []).map((issue) => ({
      setting: issue.setting,
      constraint: issue.constraint,
      ...(issue.update_mode === undefined
        ? {}
        : { update_mode: issue.update_mode }),
      ...(issue.pending_restart === undefined
        ? {}
        : { pending_restart: issue.pending_restart }),
    }));
  }
}

/** Recovery when nothing is open and no earlier cleanup must settle first. */
export const NO_TARGET_RECOVERY =
  "No app is open. Ask the user which app to investigate, then call open_binary with its local path.";

/** No app or binary session exists for an analysis request. */
export class NoBinaryOpenError extends AnalysisError {
  readonly _tag = "NoBinaryOpenError";
  /** Session admission's recovery, when it differs from the message. */
  readonly remediationAction: string | undefined;
  constructor(remediationAction?: string) {
    super(NO_TARGET_RECOVERY);
    this.remediationAction =
      remediationAction === NO_TARGET_RECOVERY ? undefined : remediationAction;
  }
}

/** Apple bundle resolution outcomes that leave no program file to open. */
export type BundleTargetConstraint =
  | "bundle_type_unsupported"
  | "bundle_info_plist_decode_budget_exceeded"
  | "bundle_info_plist_missing"
  | "bundle_layout_ambiguous"
  | "bundle_executable_undeclared"
  | "bundle_program_missing"
  | "bundle_current_version_missing"
  | "bundle_path_escapes";

/**
 * Additional constraints identified while admitting a filesystem target.
 * `target_in_use` names a transient refusal: another process holds the file
 * without read sharing, and the unchanged request succeeds once it is released.
 */
export interface BinaryTargetErrorOptions extends AnalysisErrorOptions {
  readonly constraint?:
    | "directory_requires_file"
    | "wasm_requires_static_inspection"
    | "file_format_rejected"
    | "load_selection_rejected"
    | "target_in_use"
    | BundleTargetConstraint;
  /** The load-selection input to correct, when one input is to blame. */
  readonly field?: LoadSelectionIssue["field"];
  /** Info.plist whose declaration selected, or failed to select, the program file. */
  readonly infoPlist?: string;
  /** Bundle paths examined before resolution failed. */
  readonly probedPaths?: readonly string[];
  /** Size and leading bytes read before no format recognized the content. */
  readonly observedContent?: BinaryTargetObservedContent;
  readonly remediationAction?: string;
}

/** Content facts a format refusal observed, for triage of an unrecognized file. */
export interface BinaryTargetObservedContent {
  readonly fileBytes: number;
  readonly leadingBytes: Uint8Array;
}

/** A supplied target path could not be safely opened as a supported app or binary. */
export class BinaryTargetError extends AnalysisError {
  readonly _tag = "BinaryTargetError";
  readonly constraint: BinaryTargetErrorOptions["constraint"];
  readonly field: BinaryTargetErrorOptions["field"];
  readonly infoPlist: string | undefined;
  readonly probedPaths: readonly string[] | undefined;
  readonly observedContent: BinaryTargetObservedContent | undefined;
  readonly remediationAction: string | undefined;
  /** The OS read-permission code of the cause, when the host denied access. */
  readonly systemCode: "EACCES" | "EPERM" | undefined;
  constructor(
    readonly path: string,
    readonly reason: string,
    options?: BinaryTargetErrorOptions,
  ) {
    super(`Cannot open artifact: ${reason}`, options);
    this.constraint = options?.constraint;
    this.field = options?.field;
    this.infoPlist = options?.infoPlist;
    this.probedPaths = options?.probedPaths;
    this.observedContent = options?.observedContent;
    this.remediationAction = options?.remediationAction;
    this.systemCode = readPermissionCode(options?.cause);
  }
}

const readPermissionCode = (cause: unknown): "EACCES" | "EPERM" | undefined => {
  const code: unknown =
    cause instanceof Error ? Reflect.get(cause, "code") : undefined;
  return code === "EACCES" || code === "EPERM" ? code : undefined;
};
