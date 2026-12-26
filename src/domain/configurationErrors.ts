import {
  AnalysisError,
  type AnalysisErrorOptions,
} from "./analysisErrorBase.js";
import type { LoadSelectionIssue } from "./rawBinary.js";

export interface ConfigurationSettingIssue {
  readonly setting: string;
  readonly constraint: string;
  readonly update_mode?: "runtime" | "restart";
  readonly pending_restart?: boolean;
}

export interface ConfigurationErrorOptions extends AnalysisErrorOptions {
  readonly settings?: readonly ConfigurationSettingIssue[];
  readonly remediationAction?: string;
  readonly userMessage?: string;
}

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

export const NO_TARGET_RECOVERY =
  "No app is open. Ask the user which app to investigate, then call open_binary with its local path.";

export class NoBinaryOpenError extends AnalysisError {
  readonly _tag = "NoBinaryOpenError";
  readonly remediationAction: string | undefined;
  constructor(remediationAction?: string) {
    super(NO_TARGET_RECOVERY);
    this.remediationAction =
      remediationAction === NO_TARGET_RECOVERY ? undefined : remediationAction;
  }
}

export type BundleTargetConstraint =
  | "bundle_type_unsupported"
  | "bundle_info_plist_decode_budget_exceeded"
  | "bundle_info_plist_missing"
  | "bundle_layout_ambiguous"
  | "bundle_executable_undeclared"
  | "bundle_program_missing"
  | "bundle_current_version_missing"
  | "bundle_path_escapes";

export interface BinaryTargetErrorOptions extends AnalysisErrorOptions {
  readonly constraint?:
    | "directory_requires_file"
    | "wasm_requires_static_inspection"
    | "wasm_component_requires_static_inspection"
    | "file_format_rejected"
    | "target_in_use"
    | "load_selection_rejected"
    | BundleTargetConstraint
    | "debug_companion_rejected";
  readonly field?: LoadSelectionIssue["field"] | "function_bounds_path";
  readonly infoPlist?: string;
  readonly probedPaths?: readonly string[];
  readonly observedContent?: BinaryTargetObservedContent;
  readonly remediationAction?: string;
}

export interface BinaryTargetObservedContent {
  readonly fileBytes: number;
  readonly leadingBytes: Uint8Array;
}

export class BinaryTargetError extends AnalysisError {
  readonly _tag = "BinaryTargetError";
  readonly constraint: BinaryTargetErrorOptions["constraint"];
  readonly field: BinaryTargetErrorOptions["field"];
  readonly infoPlist: string | undefined;
  readonly probedPaths: readonly string[] | undefined;
  readonly observedContent: BinaryTargetObservedContent | undefined;
  readonly remediationAction: string | undefined;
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
