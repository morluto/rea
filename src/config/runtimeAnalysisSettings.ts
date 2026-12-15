import type {
  AnalysisSettingId,
  AnalysisSettingsReader,
} from "../domain/analysisSettings.js";
import {
  currentAnalysisOperationSnapshot,
  currentAnalysisSettingOverride,
} from "../domain/analysisOperationSnapshot.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import type { AppConfig } from "./types.js";
import {
  DEFAULT_GHIDRA_VALUE_FLOW_MAX_OPERATIONS,
  DEFAULT_GHIDRA_VALUE_FLOW_MAX_INPUTS_PER_OPERATION,
  DEFAULT_GHIDRA_VALUE_FLOW_MAX_EDGES,
  DEFAULT_GHIDRA_INSTRUCTION_SEARCH_MAX_INSTRUCTIONS,
} from "../domain/analysisResourceLimits.js";
import { parseAsarListingAdmission } from "./asarListingAdmission.js";
import {
  parseAsarHeaderAdmission,
  type AsarHeaderAdmission,
} from "./asarHeaderAdmission.js";
import {
  parseCaptureDecoderHeap,
  type CaptureDecoderHeap,
} from "./captureDecoderHeap.js";
import {
  parseNativeMatchingAllowance,
  type NativeMatchingAllowance,
} from "./nativeMatchingAllowance.js";

/**
 * Read typed runtime settings at a request boundary. The views below throw the
 * `ConfigurationError` of a malformed launch seed whenever no override covers
 * it, which can first happen after startup (an override is reset); a caller
 * that admits settings per request receives that refusal as a value.
 */
export const readRuntimeSetting = <T>(
  read: () => T,
): Result<T, ConfigurationError> => {
  try {
    return ok(read());
  } catch (cause: unknown) {
    if (cause instanceof ConfigurationError) return err(cause);
    throw cause;
  }
};

/**
 * Typed views read the enclosing operation snapshot, never the ambient
 * environment. A malformed launch seed is rejected here unless that snapshot
 * supplies an override. Resetting the override reveals the same seed.
 */
export const runtimeAnalysisConfig = (
  config: AppConfig,
  read?: AnalysisSettingsReader,
): AppConfig => {
  const deadline = config.regexMatchingDeadline;
  const heap = config.regexWorkerHeapRequest;
  const scan = config.hopperCallerScanBudget;
  const bridge = config.bridgeMaxRequestBytes;
  const bridgeReply = config.bridgeMaxReplyBytes;
  const overrides = () =>
    (read === undefined
      ? currentAnalysisOperationSnapshot()?.overrides
      : read().overrides) ?? {};
  const admit = (id: AnalysisSettingId) => {
    const error = config.invalidRuntimeSeeds?.[id];
    if (error !== undefined) throw error;
  };
  const settingOverride = (id: AnalysisSettingId) => {
    const value = overrides()[id];
    if (value === undefined) admit(id);
    return value;
  };
  // Only nullable limits can use null in place of a launch seed.
  const numberOverride = (id: AnalysisSettingId) => {
    const value = settingOverride(id);
    if (value === null) admit(id);
    return value;
  };
  const bridgeLimit = (
    id: "bridge.max_request_bytes" | "bridge.max_reply_bytes",
    seed: AppConfig["bridgeMaxRequestBytes"],
  ) => ({
    get maximumBytes() {
      return numberOverride(id) ?? seed.maximumBytes;
    },
    get source() {
      return settingOverride(id) === undefined ? seed.source : "runtime";
    },
  });
  return {
    ...config,
    get ghidraStartupTimeoutMs() {
      return (
        numberOverride("ghidra.startup_timeout_ms") ??
        config.ghidraStartupTimeoutMs
      );
    },
    get hopperStartupTimeoutMs() {
      return (
        numberOverride("hopper.startup_timeout_ms") ??
        config.hopperStartupTimeoutMs
      );
    },
    get hopperStartupTimeoutSource() {
      return settingOverride("hopper.startup_timeout_ms") === undefined
        ? config.hopperStartupTimeoutSource
        : "runtime";
    },
    get ghidraDecompileTimeoutSeconds() {
      const value = settingOverride("ghidra.decompile_timeout_seconds");
      return value === null
        ? undefined
        : (value ?? config.ghidraDecompileTimeoutSeconds);
    },
    get ghidraDecompileMaxPayloadMiB() {
      const value = settingOverride("ghidra.decompile_max_payload_mib");
      return value === null
        ? undefined
        : (value ?? config.ghidraDecompileMaxPayloadMiB);
    },
    get ghidraValueFlowMaxOperations() {
      return (
        numberOverride("ghidra.value_flow_max_operations") ??
        config.ghidraValueFlowMaxOperations ??
        DEFAULT_GHIDRA_VALUE_FLOW_MAX_OPERATIONS
      );
    },
    get ghidraValueFlowMaxInputsPerOperation() {
      return (
        numberOverride("ghidra.value_flow_max_inputs_per_operation") ??
        config.ghidraValueFlowMaxInputsPerOperation ??
        DEFAULT_GHIDRA_VALUE_FLOW_MAX_INPUTS_PER_OPERATION
      );
    },
    get ghidraValueFlowMaxEdges() {
      return (
        numberOverride("ghidra.value_flow_max_edges") ??
        config.ghidraValueFlowMaxEdges ??
        DEFAULT_GHIDRA_VALUE_FLOW_MAX_EDGES
      );
    },
    get ghidraInstructionSearchMaxInstructions() {
      return (
        numberOverride("ghidra.instruction_search_max_instructions") ??
        config.ghidraInstructionSearchMaxInstructions ??
        DEFAULT_GHIDRA_INSTRUCTION_SEARCH_MAX_INSTRUCTIONS
      );
    },
    regexMatchingDeadline: {
      get deadlineMs() {
        return (
          numberOverride("regex.matching_deadline_ms") ?? deadline.deadlineMs
        );
      },
      get source() {
        return settingOverride("regex.matching_deadline_ms") === undefined
          ? deadline.source
          : "runtime";
      },
    },
    regexWorkerHeapRequest: {
      get heapMiB() {
        return numberOverride("regex.worker_heap_request_mib") ?? heap.heapMiB;
      },
      get source() {
        return settingOverride("regex.worker_heap_request_mib") === undefined
          ? heap.source
          : "runtime";
      },
    },
    hopperCallerScanBudget: {
      ...scan,
      get milliseconds() {
        return (
          numberOverride("hopper.caller_scan_budget_ms") ?? scan.milliseconds
        );
      },
      get source() {
        return settingOverride("hopper.caller_scan_budget_ms") === undefined
          ? scan.source
          : "runtime";
      },
    },
    bridgeMaxRequestBytes: bridgeLimit("bridge.max_request_bytes", bridge),
    bridgeMaxReplyBytes: bridgeLimit("bridge.max_reply_bytes", bridgeReply),
  };
};

export const runtimeAsarHeaderAdmission = (
  environment: Readonly<Record<string, string | undefined>>,
  read?: AnalysisSettingsReader,
): AsarHeaderAdmission => {
  const parsed = parseAsarHeaderAdmission(
    environment.REA_ASAR_MAX_HEADER_BYTES,
  );
  const listing = parseAsarListingAdmission(
    environment.REA_ASAR_MAX_LISTING_BYTES,
  );
  const header = () => {
    const override =
      read?.().overrides["asar.max_header_bytes"] ??
      currentAnalysisSettingOverride("asar.max_header_bytes");
    if (override !== undefined)
      return { maximumBytes: override, source: "runtime" as const };
    if (!parsed.ok) throw parsed.error;
    return parsed.value;
  };
  const expandedListing = () => {
    const override =
      read?.().overrides["asar.max_listing_bytes"] ??
      currentAnalysisSettingOverride("asar.max_listing_bytes");
    if (override !== undefined)
      return { maximumBytes: override, source: "runtime" as const };
    if (!listing.ok) throw listing.error;
    return listing.value;
  };
  if (read === undefined) return { ...header(), listing: expandedListing() };
  return {
    get maximumBytes() {
      return header().maximumBytes;
    },
    get source() {
      return header().source;
    },
    listing: {
      get maximumBytes() {
        return expandedListing().maximumBytes;
      },
      get source() {
        return expandedListing().source;
      },
    },
  };
};
export const runtimeCaptureDecoderHeap = (
  environment: Readonly<Record<string, string | undefined>>,
  read?: AnalysisSettingsReader,
): CaptureDecoderHeap => {
  const parsed = parseCaptureDecoderHeap(
    environment.REA_CAPTURE_DECODER_OLD_GENERATION_MIB,
  );
  const effective = () => {
    const override =
      read?.().overrides["capture.decoder_old_generation_mib"] ??
      currentAnalysisSettingOverride("capture.decoder_old_generation_mib");
    if (override !== undefined)
      return { oldGenerationMiB: override, source: "runtime" as const };
    if (!parsed.ok) throw parsed.error;
    return parsed.value;
  };
  if (read === undefined) return effective();
  return {
    get oldGenerationMiB() {
      return effective().oldGenerationMiB;
    },
    get source() {
      return effective().source;
    },
  };
};
/**
 * Resolve the accepted operation's allowance on each call. An invalid launch
 * value is refused only by the operation it bounds, so MCP stays available
 * and a runtime override can repair it.
 */
export const runtimeNativeMatchingAllowance =
  (
    environment: Readonly<Record<string, string | undefined>>,
    read?: AnalysisSettingsReader,
  ): (() => Result<NativeMatchingAllowance, ConfigurationError>) =>
  () => {
    const override = read?.().overrides["native.matching_representation_bytes"];
    return override === undefined
      ? parseNativeMatchingAllowance(environment)
      : ok({ maximumBytes: override, source: "runtime" });
  };
