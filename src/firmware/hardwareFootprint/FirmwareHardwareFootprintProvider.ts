import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { currentAnalysisSettingOverride } from "../../domain/analysisOperationSnapshot.js";
import {
  analysisSettingLimit,
  selectedAnalysisSetting,
} from "../../domain/analysisSettingDefinitions.js";
import {
  DEFAULT_FOOTPRINT_MAX_APERTURES,
  DEFAULT_FOOTPRINT_MAX_REPRESENTATION_BYTES,
  FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS,
  FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
  FIRMWARE_MAX_ENTRIES_SETTING,
  FIRMWARE_MAX_REPRESENTATION_BYTES_SETTING,
  firmwareHardwareFootprintBudgetLimit,
  type FirmwareHardwareFootprintBudget,
  type FirmwareHardwareFootprintReport,
  type InspectFirmwareHardwareFootprintInput,
} from "../../domain/firmware/firmwareHardwareFootprint.js";
import { inspectFirmwareHardwareFootprintSteps } from "../../domain/firmware/firmwareHardwareFootprintParser.js";
import { FIRMWARE_HARDWARE_FOOTPRINT_PROVIDER } from "../../domain/investigationProviders.js";
import { decodeLimit, malformedInput } from "../../domain/parseFailure.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { err, ok } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { FirmwareHardwareFootprintPort } from "../../ports/binaryDiagnostics/FirmwareHardwareFootprintPort.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import {
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  closeArtifactResources,
  projectStableArtifactFailure,
  readAdmittedRange,
  withStableArtifactHandle,
  yieldArtifactRead,
  type StableArtifactFileSystem,
  type StableArtifactHandle,
} from "../../resources/index.js";

const OPERATION = "inspect_firmware_hardware_footprint";

const footprintInputError = (spec: {
  readonly parameter: "base_address_hint" | "scan_offset";
  readonly reason: "invalid_format" | "out_of_range";
  readonly message: string;
  readonly remediationAction: string;
  readonly maximum?: number;
}): AnalysisInputError =>
  new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `Invalid ${spec.parameter} for ${OPERATION}: ${spec.message}`,
      remediationAction: spec.remediationAction,
      related: { parameters: [spec.parameter] },
    },
    [
      {
        path: [spec.parameter],
        reason: spec.reason,
        message: spec.message,
        ...(spec.maximum === undefined ? {} : { maximum: spec.maximum }),
      },
    ],
  );

const parseValidatedFootprintInput = (
  input: InspectFirmwareHardwareFootprintInput,
): bigint | null => {
  if ((input.scan_offset & 3) !== 0) {
    throw footprintInputError({
      parameter: "scan_offset",
      reason: "invalid_format",
      message: `scan_offset (${String(input.scan_offset)}) must be 4-byte aligned.`,
      remediationAction: "Pass a 4-byte aligned scan_offset, then retry.",
    });
  }
  const baseHint =
    input.base_address_hint === null ? null : BigInt(input.base_address_hint);
  if (baseHint !== null && baseHint >= 0x1_0000_0000_0000_0000n) {
    throw footprintInputError({
      parameter: "base_address_hint",
      reason: "out_of_range",
      message: `base_address_hint (${input.base_address_hint ?? ""}) exceeds the 64-bit address space.`,
      remediationAction:
        "Pass a hex base_address_hint within the 64-bit address space, or omit it.",
    });
  }
  return baseHint;
};

type ResolvedSettingBudget = ReturnType<typeof selectedAnalysisSetting>;

export const resolveFootprintBudgets = (input: {
  readonly max_apertures?: number | undefined;
  readonly max_representation_bytes?: number | undefined;
}): {
  readonly maxApertures: ResolvedSettingBudget;
  readonly maxRepresentationBytes: ResolvedSettingBudget;
} => ({
  maxApertures: selectedAnalysisSetting(
    input.max_apertures,
    currentAnalysisSettingOverride(FIRMWARE_MAX_ENTRIES_SETTING),
    DEFAULT_FOOTPRINT_MAX_APERTURES,
  ),
  maxRepresentationBytes: selectedAnalysisSetting(
    input.max_representation_bytes,
    currentAnalysisSettingOverride(FIRMWARE_MAX_REPRESENTATION_BYTES_SETTING),
    DEFAULT_FOOTPRINT_MAX_REPRESENTATION_BYTES,
  ),
});

const readAndTriageFootprintHandle = async (
  handle: StableArtifactHandle,
  input: InspectFirmwareHardwareFootprintInput,
  resolved: {
    readonly baseHint: bigint | null;
    readonly maxApertures: ResolvedSettingBudget;
    readonly maxRepresentationBytes: ResolvedSettingBudget;
  },
  signal: AbortSignal | undefined,
): Promise<FirmwareHardwareFootprintReport> => {
  assertArtifactReadActive(signal);
  if (handle.size < 4) {
    throw malformedInput(
      FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
      `Firmware file (${String(handle.size)} bytes) is shorter than 4 bytes.`,
    );
  }
  if (input.scan_offset > 0 && handle.size - input.scan_offset < 4) {
    const maxOff = Math.floor((handle.size - 4) / 4) * 4;
    throw footprintInputError({
      parameter: "scan_offset",
      reason: "out_of_range",
      message: `scan_offset (${String(input.scan_offset)}) leaves fewer than 4 bytes in the ${String(handle.size)}-byte file.`,
      remediationAction: `Pass a 4-byte aligned scan_offset between 0 and ${String(maxOff)}.`,
      maximum: maxOff,
    });
  }

  const availableFromScan = Math.max(0, handle.size - input.scan_offset);
  const windowBytes = Math.min(availableFromScan, input.max_scan_bytes);
  const slice =
    input.scan_offset === 0
      ? handle.prefix.subarray(0, windowBytes)
      : await readAdmittedRange(
          FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
          handle,
          input.scan_offset,
          windowBytes,
        );
  const truncatedByScanBudget = windowBytes < availableFromScan;

  const steps = inspectFirmwareHardwareFootprintSteps({
    artifactPath: input.path,
    artifactSha256: handle.sha256,
    artifactSizeBytes: handle.size,
    architectureHint: input.architecture_hint,
    baseAddressHint: resolved.baseHint,
    scanOffset: input.scan_offset,
    scanBytes: slice,
    truncatedByScanBudget,
    maxApertures: resolved.maxApertures.value,
    maxRepresentationBytes: resolved.maxRepresentationBytes.value,
  });

  while (true) {
    const next = steps.next();
    if (next.done) {
      if (!next.value.ok) throw next.value.error;
      return next.value.value;
    }
    await yieldArtifactRead(signal);
  }
};

/** Single-pass bare-metal architecture, MMIO aperture, and subsystem triage provider. */
export class FirmwareHardwareFootprintProvider implements FirmwareHardwareFootprintPort {
  readonly identity = FIRMWARE_HARDWARE_FOOTPRINT_PROVIDER;
  readonly #resources = new ArtifactResourceScope();
  readonly #fileSystem: StableArtifactFileSystem | undefined;

  constructor(options?: { readonly fileSystem?: StableArtifactFileSystem }) {
    this.#fileSystem = options?.fileSystem;
  }

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      FIRMWARE_HARDWARE_FOOTPRINT_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectFirmwareHardwareFootprintInput,
    options?: ExecutionOptions,
  ) {
    let completed: FirmwareHardwareFootprintReport | undefined;
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    const desiredEnd = input.scan_offset + input.max_scan_bytes;
    const budgets = resolveFootprintBudgets(input);

    try {
      return await this.#resources.run(async () => {
        assertArtifactReadActive(options?.signal);
        const baseHint = parseValidatedFootprintInput(input);
        const report =
          await withStableArtifactHandle<FirmwareHardwareFootprintReport>(
            input.path,
            input.max_file_bytes,
            {
              signal: options?.signal,
              ...(this.#fileSystem === undefined
                ? {}
                : { fileSystem: this.#fileSystem }),
              resourceScope: this.#resources,
              retainBytes: (size) =>
                input.scan_offset === 0 ? Math.min(size, desiredEnd) : 0,
              onIdentity: (id) => {
                observed = id;
              },
              onVerifiedResult: (val) => {
                completed = val;
              },
            },
            (handle) =>
              readAndTriageFootprintHandle(
                handle,
                input,
                { baseHint, ...budgets },
                options?.signal,
              ),
          );
        return ok(report);
      });
    } catch (cause) {
      return err(
        footprintFailure(cause, { input, budgets, observed, completed }),
      );
    }
  }
}

const withParameterBudgetReq = (
  parameter: FirmwareHardwareFootprintBudget,
  effectiveValue: number,
  required: number | bigint | undefined,
) => ({
  ...firmwareHardwareFootprintBudgetLimit(parameter, effectiveValue),
  ...(typeof required === "number" &&
  required <= FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS[parameter].maximum
    ? { required_value: required }
    : {}),
});

const withSettingBudgetReq = (
  setting:
    | typeof FIRMWARE_MAX_ENTRIES_SETTING
    | typeof FIRMWARE_MAX_REPRESENTATION_BYTES_SETTING,
  resolved: ResolvedSettingBudget,
  maxCap: number,
  required: number | bigint | undefined,
) => ({
  ...analysisSettingLimit(setting, resolved.value, resolved.source),
  ...(typeof required === "number" && required <= maxCap
    ? { required_value: required }
    : {}),
});

const footprintFailure = (
  cause: unknown,
  ctx: {
    readonly input: InspectFirmwareHardwareFootprintInput;
    readonly budgets: ReturnType<typeof resolveFootprintBudgets>;
    readonly observed?:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    readonly completed?: FirmwareHardwareFootprintReport | undefined;
  },
) => {
  const { input, budgets, observed, completed } = ctx;
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: FIRMWARE_HARDWARE_FOOTPRINT_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "firmware hardware footprint",
      fallbackMessage: "Firmware hardware footprint triage failed.",
      recognise: (failure) => {
        if (isParseLimit(failure, FIRMWARE_HARDWARE_FOOTPRINT_FORMAT)) {
          const { name, required } = failure.failure.limit;
          if (name === "max_apertures") {
            return parseLimitConstraint(OPERATION, "capacity", failure, {
              retryable: false,
              limit: withSettingBudgetReq(
                FIRMWARE_MAX_ENTRIES_SETTING,
                budgets.maxApertures,
                FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS.max_apertures.maximum,
                required,
              ),
            });
          }
          if (name === "max_representation_bytes") {
            return parseLimitConstraint(OPERATION, "memory", failure, {
              retryable: false,
              limit: withSettingBudgetReq(
                FIRMWARE_MAX_REPRESENTATION_BYTES_SETTING,
                budgets.maxRepresentationBytes,
                FIRMWARE_HARDWARE_FOOTPRINT_BUDGETS.max_representation_bytes
                  .maximum,
                required,
              ),
            });
          }
        }
        return undefined;
      },
      fileSize: (failure) => {
        const requiredBytes =
          failure.observedBytes === undefined
            ? undefined
            : failure.observedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(failure.observedBytes)
              : failure.observedBytes;
        return parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            FIRMWARE_HARDWARE_FOOTPRINT_FORMAT,
            failure.message,
            {
              name: "max_file_bytes",
              maximum: input.max_file_bytes,
              ...(requiredBytes === undefined
                ? {}
                : { required: requiredBytes }),
            },
            { cause: failure },
          ),
          {
            retryable: false,
            limit: withParameterBudgetReq(
              "max_file_bytes",
              input.max_file_bytes,
              requiredBytes,
            ),
          },
        );
      },
    }),
  );
  if (completed !== undefined) primary.retainPartialObservation(completed);
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    FIRMWARE_HARDWARE_FOOTPRINT_PROVIDER.id,
    OPERATION,
    observed,
  );
};
