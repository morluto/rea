import { nodeCodecResult } from "../kernel/nodeCodecResult.js";
import type { UefiDecodeFormat } from "./FfsSections.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import { hostRangeErrorKind } from "../domain/parseFailure.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { inflate } from "node:zlib";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  ArtifactResourceScope,
  readStableArtifact,
} from "../resources/index.js";
import {
  createAnalysisExecution,
  type AnalysisExecution,
  type ExecutionOptions,
  type ProviderAvailability,
} from "../ports/AnalysisProvider.js";
import type { UefiAnalysisPort } from "../ports/uefi/UefiAnalysisPort.js";
import {
  cancelledBy,
  carriedReason,
  AnalysisInputError,
  AnalysisTimeoutError,
} from "../domain/analysisErrorCore.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { jsonValueSchema, ownedJsonValueSchema } from "../domain/jsonValue.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Result } from "../domain/result.js";
import { UEFI_FIRMWARE_LIMITS } from "../domain/uefi/uefiLimits.js";
import {
  parameterBudgetLimit,
  type ParameterBudget,
} from "../domain/parameterBudget.js";
import { Budget } from "../domain/budget.js";
import {
  UEFI_STAGING_BUDGETS,
  uefiResultSchemas,
  type UefiExtractResult,
  type UefiInspectResult,
  type UefiNvramInspectResult,
  type UefiRequest,
} from "../domain/uefi/uefiFirmwareAnalysis.js";
import type {
  UefiImageScanSummary,
  UefiDecodeResult,
  UefiPayload,
} from "./UefiScanContext.js";
import { scanUefiImage } from "./UefiImageScan.js";
import {
  scanEdk2VariableStores,
  type Edk2NvramStore,
} from "./UefiEdk2Nvram.js";
import { scanAmiNvramStores, type AmiNvramStore } from "./UefiNvram.js";
import { uefiFailureDialect } from "./UefiFailures.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  publishUefiFiles,
  type UefiPublicationEntry,
} from "./UefiPublication.js";
import { UefiLzmaSession } from "./UefiLzmaSession.js";
import { UEFI_PROVIDER_IDENTITY } from "./UefiProviderIdentity.js";

const inflateBounded = promisify(inflate);

const hex = (value: number): string => `0x${value.toString(16)}`;

type UefiStagingBudgetKey = keyof typeof UEFI_STAGING_BUDGETS;

const UEFI_STAGING_BUDGET_KEYS = [
  "max_output_files",
  "max_output_bytes",
] as const satisfies readonly UefiStagingBudgetKey[];

const formatBudgetQuantity = (
  value: number | string,
  unit: ParameterBudget["unit"],
): string => (unit === "count" ? String(value) : `${String(value)} ${unit}`);

const formatBudgetRange = (budget: ParameterBudget): string =>
  formatBudgetQuantity(
    `${String(budget.minimum)}..${String(budget.maximum)}`,
    budget.unit,
  );

interface UefiOutputBudgetSummary {
  readonly primaryParameter: UefiStagingBudgetKey;
  readonly requiredValue: number;
  readonly gapDetail: string;
  readonly remediation: string;
  readonly limitation: string;
}

/**
 * Summarize an exhausted UEFI publication budget from both the first control
 * that stopped each withheld payload and the total candidate files/bytes.
 */
export const summarizeUefiOutputBudget = (
  input: Readonly<Record<UefiStagingBudgetKey, number>>,
  unpublished: Readonly<Record<UefiStagingBudgetKey, number>>,
  requiredByBudget: Readonly<Record<UefiStagingBudgetKey, number>>,
  unpublishedBytes: number,
): UefiOutputBudgetSummary => {
  const unpublishedCount =
    unpublished.max_output_files + unpublished.max_output_bytes;
  // The check order in stage() makes max_output_files the primary control
  // when both budgets stopped work; report one measured fact, not one gap
  // per withheld payload.
  const primaryParameter: UefiStagingBudgetKey =
    unpublished.max_output_files > 0 ? "max_output_files" : "max_output_bytes";
  const requiredValue = requiredByBudget[primaryParameter];
  const insufficientBudgets = UEFI_STAGING_BUDGET_KEYS.filter(
    (key) => requiredByBudget[key] > input[key],
  );
  const allRaisable = insufficientBudgets.every(
    (key) =>
      input[key] < UEFI_STAGING_BUDGETS[key].maximum &&
      requiredByBudget[key] <= UEFI_STAGING_BUDGETS[key].maximum,
  );
  const remediation = allRaisable
    ? `Raise ${insufficientBudgets
        .map((key) => {
          const budget = UEFI_STAGING_BUDGETS[key];
          return `${key} to at least ${formatBudgetQuantity(requiredByBudget[key], budget.unit)} (range ${formatBudgetRange(budget)})`;
        })
        .join(
          " and ",
        )} for the next call, or select a volume, file or section target; extract again into another absent output_directory.`
    : `${insufficientBudgets
        .map((key) => {
          const budget = UEFI_STAGING_BUDGETS[key];
          const range = formatBudgetRange(budget);
          if (input[key] >= budget.maximum) {
            return `${key} is already at its maximum (${range})`;
          }
          const requiredText = formatBudgetQuantity(
            requiredByBudget[key],
            budget.unit,
          );
          if (requiredByBudget[key] > budget.maximum) {
            return `${key} requires ${requiredText}, above its maximum (${range})`;
          }
          return `${key} requires at least ${requiredText} (range ${range})`;
        })
        .join(
          "; ",
        )}. Select a narrower volume, file or section target and extract again into another absent output_directory.`;
  const stoppedSummary = (includeMaximum: boolean): string =>
    UEFI_STAGING_BUDGET_KEYS.filter((key) => unpublished[key] > 0)
      .map((key) =>
        includeMaximum
          ? `${key} ${String(input[key])} (maximum ${String(UEFI_STAGING_BUDGETS[key].maximum)}) stopped ${String(unpublished[key])}`
          : `${key} ${String(input[key])} stopped ${String(unpublished[key])}`,
      )
      .join("; ");
  const prefix = `The output budget kept ${String(unpublishedCount)} payload(s) (${String(unpublishedBytes)} bytes) from publication: `;
  const limitationAction = allRaisable
    ? "Extract again into another absent output_directory with a larger limit, or select a volume, file or section target."
    : "Select a narrower volume, file or section target and extract again into another absent output_directory.";
  return {
    primaryParameter,
    requiredValue,
    gapDetail: `${prefix}${stoppedSummary(false)}. ${remediation}`,
    remediation,
    limitation: `${prefix}${stoppedSummary(true)}. ${limitationAction}`,
  };
};

const dataDigest = (
  image: Buffer,
  offset: number,
  length: number,
  checkpoint: () => void,
): string => {
  checkpoint();
  return sha256Hex(image.subarray(offset, offset + length));
};

const mapAmiNvramStores = (
  stores: readonly AmiNvramStore[],
  image: Buffer,
  checkpoint: () => void,
): UefiNvramInspectResult["stores"] =>
  stores.map((store) => ({
    offset: store.offset,
    name: store.name,
    variables: store.variables.map((variable) => ({
      offset: variable.offset,
      name: variable.name,
      attributes: variable.attributes,
      next: variable.next,
      guid_index: variable.guidIndex,
      guid: variable.guid,
      depth: variable.depth,
      parent_offset: variable.parentOffset,
      data_offset: variable.dataOffset,
      data_length: variable.dataLength,
      data_sha256: dataDigest(
        image,
        variable.dataOffset,
        variable.dataLength,
        checkpoint,
      ),
    })),
    trailing_padding: store.trailingPadding,
  }));

const mapEdk2NvramStores = (
  stores: readonly Edk2NvramStore[],
  image: Buffer,
  checkpoint: () => void,
): NonNullable<UefiNvramInspectResult["edk2_stores"]> =>
  stores.map((store) => ({
    offset: store.offset,
    store_guid: store.storeGuid,
    size: store.size,
    store_format: store.storeFormat,
    store_state: store.storeState,
    authenticated: store.authenticated,
    variables: store.variables.map((variable) => ({
      offset: variable.offset,
      name: variable.name,
      state: variable.state,
      state_raw: variable.stateRaw,
      attributes: variable.attributes,
      vendor_guid: variable.vendorGuid,
      data_offset: variable.dataOffset,
      data_length: variable.dataLength,
      data_sha256: dataDigest(
        image,
        variable.dataOffset,
        variable.dataLength,
        checkpoint,
      ),
    })),
  }));

const AMI_NVRAM_ABSENT =
  "No AMI NVRAM variable stores (NVAR chains) were found in the image.";
const EDK2_NVRAM_ABSENT =
  "No EDK2 variable stores (gEfiVariableGuid / gEfiAuthenticatedVariableGuid) were found in the image.";
const EDK2_NVRAM_UNESTABLISHED =
  "No formatted EDK2 variable store was found; the store signatures listed above were examined and rejected, so the image may still hold a damaged store.";
const EDK2_NVRAM_UNCHECKED =
  "EDK2 variable-store search did not finish; whether the image holds a store remains unknown.";

const nvramLimitations = (
  ami: ReturnType<typeof scanAmiNvramStores>,
  edk2: ReturnType<typeof scanEdk2VariableStores>,
): string[] => {
  const limitations = [...ami.limitations, ...edk2.limitations];
  if (ami.stores.length === 0 && edk2.stores.length === 0) {
    if (ami.absent) limitations.push(AMI_NVRAM_ABSENT);
    if (edk2.absent) limitations.push(EDK2_NVRAM_ABSENT);
    else if (edk2.rejectedSignatures > 0)
      limitations.push(EDK2_NVRAM_UNESTABLISHED);
    else if (edk2.coverage === "partial")
      limitations.push(EDK2_NVRAM_UNCHECKED);
  }
  return limitations;
};

type ExtractInput = Extract<
  UefiRequest,
  { operation: "extract_uefi_firmware" }
>["input"];
type ExtractedFile = UefiExtractResult["files"][number];

/**
 * Map each FFS file and section logical path to the file that owns it. Decoded
 * streams are named by their carrier section, so they resolve to that file.
 */
const ffsFileOwners = (
  scan: UefiImageScanSummary,
): ReadonlyMap<string, NonNullable<ExtractedFile["ffs_file"]>> => {
  const owners = new Map<string, NonNullable<ExtractedFile["ffs_file"]>>();
  for (const volume of scan.volumes)
    for (const file of volume.ffs_files) {
      const owner = {
        guid: file.guid,
        ui_string: file.ui_string,
        type_name: file.type_name,
        logical_path: file.logical_path,
      };
      owners.set(file.logical_path, owner);
      for (const section of file.sections)
        owners.set(section.logical_path, owner);
    }
  return owners;
};
type ExtractionRange = UefiPayload["range"];

/** Offsets are scoped to the scanner's exact stream and may repeat across streams. */
const selectTarget = (
  scan: UefiImageScanSummary,
  target: ExtractInput["target"],
) => {
  if (target.kind === "whole-image") {
    return {
      offset: 0,
      length: scan.inputSize,
      logical_path: "flash",
      source_stream: null,
    };
  }
  const matches = (record: {
    offset: number;
    source_stream: string | null;
  }): boolean =>
    record.offset === target.offset &&
    (target.source_stream === undefined ||
      record.source_stream === target.source_stream);
  const records =
    target.kind === "volume"
      ? scan.volumes
      : target.kind === "ffs-file"
        ? scan.volumes.flatMap((volume) => volume.ffs_files)
        : scan.volumes.flatMap((volume) =>
            volume.ffs_files.flatMap((file) => file.sections),
          );
  const selected = records.filter(matches);
  const record = selected[0];
  if (record === undefined) {
    const message = `No mapped ${target.kind} at ${hex(target.offset)} in the selected stream.`;
    throw new AnalysisInputError(
      "extract_uefi_firmware",
      {
        userMessage: message,
        remediationAction:
          "Find valid volume, file and section offsets with inspect_uefi_firmware (view kind uefi-firmware), then pass one as target.offset with its source_stream.",
        conformsToInputContract: true,
        related: { operations: ["inspect_uefi_firmware"] },
      },
      [{ path: ["target"], reason: "invalid_value", message }],
    );
  }
  if (selected.length > 1) {
    const message = `The ${target.kind} offset ${hex(target.offset)} appears in multiple streams. Select one with source_stream: ${selected.map(({ source_stream }) => JSON.stringify(source_stream)).join(", ")}.`;
    throw new AnalysisInputError(
      "extract_uefi_firmware",
      {
        userMessage: message,
        remediationAction:
          "Retry with target.source_stream set to one of the listed streams.",
        conformsToInputContract: true,
      },
      [{ path: ["target"], reason: "invalid_value", message }],
    );
  }
  return record;
};

/**
 * Pure TypeScript UEFI provider: static flash-image cartography plus budgeted
 * extraction. LZMA payloads decode through one owned, freshly spawned node
 * worker per stream; budgets are enforced by the worker reply contract. No
 * prlimit wrapper and no external tools are involved.
 */
export class UefiAnalysisProvider implements UefiAnalysisPort {
  #closing = false;
  #tail: Promise<void> = Promise.resolve();
  readonly #resources = new ArtifactResourceScope();
  readonly #workerModulePath: string;
  #lastScan:
    | { readonly key: string; readonly summary: UefiImageScanSummary }
    | undefined;

  constructor(
    workerModulePath: string = fileURLToPath(
      new URL("./UefiLzmaWorker.js", import.meta.url),
    ),
  ) {
    this.#workerModulePath = workerModulePath;
  }

  async inspectAvailability(): Promise<ProviderAvailability> {
    return {
      status: "available",
      code: null,
      reason: null,
      diagnostics: {
        decoder: "lzma-purejs (owned worker)",
        external_tools: "none",
      },
    };
  }

  async close(): Promise<void> {
    this.#closing = true;
    await this.#tail.catch(() => undefined);
    this.#lastScan = undefined;
    await this.#resources.close();
  }

  async execute(
    request: UefiRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (this.#closing) {
      return {
        ok: false,
        error: new AnalysisInputError(request.operation, { cause: undefined }, [
          {
            path: [],
            reason: "invalid_value",
            message: "rea-uefi provider is closed; construct a new provider.",
          },
        ]),
      };
    }
    // Admit one operation at a time so the advertised single decode-worker lane
    // cannot become one worker per overlapping call.
    const signal = options?.signal;
    if (signal?.aborted) return this.#cancelled(request, signal.reason);
    const started = { value: false };
    const queued = this.#serialize(async () => {
      started.value = true;
      // A queued request cancelled while waiting must not run behind the active
      // one; skip it when it reaches the head of the queue.
      if (signal?.aborted) return this.#cancelled(request, signal.reason);
      return this.#executeWithDeadline(request, options);
    });
    // Let a caller stop waiting on a not-yet-started request immediately.
    return signal === undefined
      ? queued
      : this.#raceWithAbort(queued, request, signal, started);
  }

  #cancelled(
    request: UefiRequest,
    reason: unknown,
  ): Result<AnalysisExecution, AnalysisError> {
    return {
      ok: false,
      error: cancelledBy(request.operation, carriedReason(reason)),
    };
  }

  #raceWithAbort(
    queued: Promise<Result<AnalysisExecution, AnalysisError>>,
    request: UefiRequest,
    signal: AbortSignal,
    started: { value: boolean },
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (signal.aborted && !started.value) {
      return Promise.resolve(this.#cancelled(request, signal.reason));
    }
    return new Promise<Result<AnalysisExecution, AnalysisError>>((resolve) => {
      const onAbort = () => {
        // Only a not-yet-started job may return early; a started job must finish
        // so its cleanup and completed work are preserved.
        if (!started.value) resolve(this.#cancelled(request, signal.reason));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      queued.then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (cause: unknown) => {
          signal.removeEventListener("abort", onAbort);
          resolve({
            ok: false,
            error: classifyProviderFailure(
              cause,
              uefiFailureDialect(request.operation, request.input.path),
            ),
          });
        },
      );
    });
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(task, task);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Bound the whole request with one deadline, including every decode stage. */
  async #executeWithDeadline(
    request: UefiRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const controller = new AbortController();
    const timeoutMs = UEFI_FIRMWARE_LIMITS.timeoutMs;
    const deadline = performance.now() + timeoutMs;
    const deadlineReason = new AnalysisTimeoutError(
      request.operation,
      timeoutMs,
    );
    const expire = () => controller.abort(deadlineReason);
    const timer = setTimeout(expire, timeoutMs);
    const parent = options?.signal;
    const onParentAbort = () =>
      controller.abort(
        cancelledBy(request.operation, carriedReason(parent?.reason)),
      );
    if (parent?.aborted) onParentAbort();
    else parent?.addEventListener("abort", onParentAbort, { once: true });
    const checkpoint = (): void => {
      if (performance.now() >= deadline) expire();
      controller.signal.throwIfAborted();
    };
    try {
      return {
        ok: true,
        value: await this.#executeWithSignal(
          request,
          controller.signal,
          checkpoint,
        ),
      };
    } catch (cause: unknown) {
      return {
        ok: false,
        error: classifyProviderFailure(
          cause,
          uefiFailureDialect(request.operation, request.input.path),
        ),
      };
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    }
  }

  async #executeWithSignal(
    request: UefiRequest,
    signal: AbortSignal,
    checkpoint: () => void,
  ): Promise<AnalysisExecution> {
    const retainObservation = (
      failure: AnalysisError,
      value: AnalysisExecution,
    ): AnalysisError =>
      failure.retainPartialObservation({
        kind: "uefi",
        result: value.result,
        provenance: jsonValueSchema.parse(value.subject),
      });
    const finishObservation = (value: AnalysisExecution): AnalysisExecution => {
      try {
        checkpoint();
        return value;
      } catch (cause: unknown) {
        throw retainObservation(
          classifyProviderFailure(
            cause,
            uefiFailureDialect(request.operation, request.input.path),
          ),
          value,
        );
      }
    };
    return this.#resources.run(async () => {
      checkpoint();
      const snapshot = await readStableArtifact(
        request.input.path,
        UEFI_FIRMWARE_LIMITS.inputBytes,
        signal,
        undefined,
        this.#resources,
      );
      checkpoint();
      if (request.operation === "inspect_uefi_nvram") {
        const value = this.#inspectNvram(
          request,
          snapshot.sha256,
          snapshot.bytes,
          checkpoint,
        );
        return finishObservation(value);
      }
      const scanKey = `${snapshot.sha256}:${String(request.input.max_depth)}:${String(request.input.max_volumes)}:${String(request.input.max_files)}`;
      let scan: UefiImageScanSummary;
      let completedInspection: AnalysisExecution | undefined;
      if (this.#lastScan?.key === scanKey) {
        scan = this.#lastScan.summary;
      } else {
        const lzmaSession = new UefiLzmaSession(
          this.#workerModulePath,
          request.operation,
          this.#resources,
        );
        try {
          scan = await scanUefiImage(
            snapshot.bytes,
            {
              maxDepth: request.input.max_depth,
              maxVolumes: request.input.max_volumes,
              maxFiles: request.input.max_files,
            },
            ({ payload, format, maxOutputBytes }) =>
              this.#decodeStream(
                lzmaSession,
                payload,
                format,
                maxOutputBytes,
                signal,
              ),
            checkpoint,
          );
        } catch (cause: unknown) {
          const primary = classifyProviderFailure(
            cause,
            uefiFailureDialect(request.operation, request.input.path),
          );
          await lzmaSession.close(primary);
          throw primary;
        }
        this.#lastScan = { key: scanKey, summary: scan };
        if (request.operation === "inspect_uefi_firmware") {
          completedInspection = this.#inspect(request, snapshot.sha256, scan);
        }
        try {
          await lzmaSession.close();
        } catch (cause: unknown) {
          let cleanupFailure = classifyProviderFailure(
            cause,
            uefiFailureDialect(request.operation, request.input.path),
          );
          let interruption: AnalysisError | undefined;
          try {
            checkpoint();
          } catch (abortCause: unknown) {
            interruption = classifyProviderFailure(
              abortCause,
              uefiFailureDialect(request.operation, request.input.path),
            );
          }
          if (interruption !== undefined) {
            if (completedInspection !== undefined) {
              interruption = retainObservation(
                interruption,
                completedInspection,
              );
            }
            cleanupFailure = analysisErrorWithCleanupDependencies(
              interruption,
              cleanupFailure,
              request.operation,
            );
          }
          throw completedInspection === undefined
            ? cleanupFailure
            : retainObservation(cleanupFailure, completedInspection);
        }
      }
      if (request.operation === "extract_uefi_firmware") {
        checkpoint();
        return this.#extract(
          request,
          snapshot.sha256,
          scan,
          signal,
          checkpoint,
        );
      }
      return finishObservation(
        completedInspection ?? this.#inspect(request, snapshot.sha256, scan),
      );
    });
  }

  #inspect(
    request: Extract<UefiRequest, { operation: "inspect_uefi_firmware" }>,
    imageSha256: string,
    scan: UefiImageScanSummary,
  ): AnalysisExecution {
    const firstVolume = scan.volumes[0];
    const entryBasis =
      firstVolume === undefined
        ? ("unknown" as const)
        : firstVolume.offset === 0
          ? ("fv-at-zero" as const)
          : scan.pspTables.some((table) => table.offset < firstVolume.offset)
            ? ("amd-psp-first" as const)
            : ("scanned" as const);
    const result: UefiInspectResult =
      uefiResultSchemas.inspect_uefi_firmware.parse({
        parser: { name: "rea-uefi", version: UEFI_PROVIDER_IDENTITY.version },
        input_size: scan.inputSize,
        flash_image: {
          sha256: imageSha256,
          size: scan.inputSize,
          entry_basis: entryBasis,
        },
        firmware_volumes: scan.volumes,
        psp_tables: scan.pspTables.map((table) => ({
          offset: table.offset,
          length: table.length,
          table_magic: table.tableMagic,
          total_entries: table.totalEntries,
          entries: table.entries.map((entry) => ({
            type: entry.type,
            declared_location: entry.declaredLocation,
            declared_location_raw: entry.declaredLocationRaw,
            address_mode: entry.addressMode,
            declared_size: entry.declaredSize,
            image_offset: entry.imageOffset,
            sha256: entry.sha256,
            location_basis: entry.locationBasis,
          })),
          entry_stride_basis: table.entryStrideBasis,
        })),
        psp_candidates: scan.pspCandidates,
        unknown_regions: scan.unknownRegions,
        integrity: scan.integrity,
        coverage: scan.coverage,
        limitations: [...scan.limitations],
      });
    return createAnalysisExecution(result, UEFI_PROVIDER_IDENTITY, {
      subject: {
        path: request.input.path,
        sha256: imageSha256,
        format: "file",
      },
      locations: [{ kind: "artifact-path", path: request.input.path }],
      limitations: [
        ...scan.limitations,
        "Static cartography only; no executable code is loaded or emulated.",
      ],
    });
  }

  /** AMI NVAR and EDK2 variable stores are parsed from the raw image. */
  #inspectNvram(
    request: Extract<UefiRequest, { operation: "inspect_uefi_nvram" }>,
    imageSha256: string,
    image: Buffer,
    checkpoint: () => void,
  ): AnalysisExecution {
    // One structural record ceiling covers the whole inspection.
    const records = new Budget(UEFI_FIRMWARE_LIMITS.scanRecords);
    const ami = scanAmiNvramStores(
      image,
      request.input.max_stores,
      request.input.max_depth,
      checkpoint,
      records,
    );
    const edk2 = scanEdk2VariableStores(
      image,
      request.input.max_stores,
      checkpoint,
      records,
    );
    const limitations = nvramLimitations(ami, edk2);
    const result: UefiNvramInspectResult =
      uefiResultSchemas.inspect_uefi_nvram.parse({
        parser: { name: "rea-uefi", version: UEFI_PROVIDER_IDENTITY.version },
        input_size: image.length,
        image_sha256: imageSha256,
        stores: mapAmiNvramStores(ami.stores, image, checkpoint),
        edk2_stores: mapEdk2NvramStores(edk2.stores, image, checkpoint),
        coverage:
          ami.coverage === "partial" || edk2.coverage === "partial"
            ? "partial"
            : "complete",
        limitations,
      });
    return createAnalysisExecution(result, UEFI_PROVIDER_IDENTITY, {
      subject: {
        path: request.input.path,
        sha256: imageSha256,
        format: "file",
      },
      locations: [{ kind: "artifact-path", path: request.input.path }],
      limitations: [
        ...limitations,
        "Static AMI NVAR and EDK2 variable-store parsing only; variable bytes are reported, never interpreted or executed.",
      ],
    });
  }

  async #extract(
    request: Extract<UefiRequest, { operation: "extract_uefi_firmware" }>,
    imageSha256: string,
    scan: UefiImageScanSummary,
    signal: AbortSignal,
    checkpoint: () => void,
  ): Promise<AnalysisExecution> {
    const input = request.input;
    const selection = selectTarget(scan, input.target);
    const includes = (path: string) =>
      path === selection.logical_path ||
      path.startsWith(`${selection.logical_path}/`);
    const gaps: UefiExtractResult["extraction_gaps"] = [];
    const derivations: UefiExtractResult["derivations"] = [];
    const plan: UefiPublicationEntry[] = [];
    const emittedStreams = new Set<string>();
    let stagedBytes = 0;
    let candidateFiles = 0;
    let candidateBytes = 0;
    // Payloads the caller's output budget kept from publication, by the
    // first parameter that stopped each one.
    const unpublished: Record<UefiStagingBudgetKey, number> = {
      max_output_files: 0,
      max_output_bytes: 0,
    };
    let unpublishedBytes = 0;

    const gap = (
      kind: UefiExtractResult["extraction_gaps"][number]["kind"],
      logical_path: string,
      source_stream: string | null,
      range: ExtractionRange | null,
      detail: string,
      facts?: Pick<
        UefiExtractResult["extraction_gaps"][number],
        "limit" | "remediation"
      >,
    ): UefiExtractResult["extraction_gaps"][number] => {
      const entry = {
        kind,
        logical_path,
        source_stream,
        range: range !== null && range.length > 0 ? range : null,
        detail,
        ...(facts?.limit === undefined ? {} : { limit: facts.limit }),
        ...(facts?.remediation === undefined
          ? {}
          : { remediation: facts.remediation }),
      };
      gaps.push(entry);
      return entry;
    };

    const owners = ffsFileOwners(scan);
    const ownerOf = (logicalPath: string): ExtractedFile["ffs_file"] =>
      owners.get(logicalPath) ?? null;

    const stage = (
      logicalPath: string,
      suffix: string,
      payload: UefiPayload,
      source: ExtractedFile["source"],
      parentLogicalPath: string | null,
      mediaType: string | null = null,
    ): string | null => {
      checkpoint();
      if (payload.bytes.length === 0) return null;
      candidateFiles += 1;
      candidateBytes += payload.bytes.length;
      const stoppedBy =
        plan.length >= input.max_output_files
          ? "max_output_files"
          : stagedBytes + payload.bytes.length > input.max_output_bytes
            ? "max_output_bytes"
            : undefined;
      if (stoppedBy !== undefined) {
        // One aggregate fact replaces a gap per withheld payload; the caller
        // needs the control that stopped the work, not one line per file.
        unpublished[stoppedBy] += 1;
        unpublishedBytes += payload.bytes.length;
        return null;
      }
      // Logical labels retain ':' and brackets. Output paths use portable
      // characters and distinguish repeated GUIDs by their observed file offset.
      const relativePath = `${logicalPath.replaceAll(":", "-").replaceAll("[", "-").replaceAll("]", "")}.${suffix}.bin`;
      stagedBytes += payload.bytes.length;
      plan.push({
        relativePath,
        bytes: payload.bytes,
        facts: {
          original_file_range:
            payload.sourceStream === null ? payload.range : null,
          source_stream: payload.sourceStream,
          source_range: payload.range,
          runtime_address: null,
          media_type: mediaType,
          source,
          parent_logical_path: parentLogicalPath,
          ffs_file: ownerOf(logicalPath),
        },
      });
      return relativePath;
    };

    const recordDerivation = (stream: string | null): void => {
      if (stream === null || emittedStreams.has(stream)) return;
      const decoded = scan.decodedStreams.get(stream);
      if (decoded === undefined)
        throw new Error(`Missing decoded source ${stream}.`);
      const { carrier, format, decoderVersion } = decoded;
      recordDerivation(carrier.sourceStream);
      emittedStreams.add(stream);
      const child = includes(stream)
        ? stage(
            stream,
            "decoded",
            {
              bytes: decoded.bytes,
              sourceStream: stream,
              range: { offset: 0, length: decoded.bytes.length },
            },
            `decompressed-${format}`,
            stream,
          )
        : null;
      derivations.push({
        parent_path: stream,
        parent_file_range: carrier.sourceStream === null ? carrier.range : null,
        parent_stream: carrier.sourceStream,
        parent_stream_range: carrier.range,
        child_path: child,
        child_stream: stream,
        handler: `${format === "zlib" ? "node-zlib" : "lzma-purejs"}@${decoderVersion}${format === "lzmaf86" ? "+x86-bcj" : ""}`,
      });
    };

    recordDerivation(selection.source_stream);
    for (const volume of scan.volumes) {
      for (const file of volume.ffs_files) {
        checkpoint();
        if (includes(file.logical_path)) {
          recordDerivation(file.source_stream);
          const raw = scan.payloads.get(file.logical_path);
          if (raw !== undefined) {
            stage(file.logical_path, "body", raw, "uncompressed-payload", null);
          }
        }
        for (const section of file.sections) {
          if (!includes(section.logical_path)) continue;
          checkpoint();
          if (section.truncated || section.malformed) continue;
          const path = section.logical_path;
          recordDerivation(section.source_stream);
          const payload = scan.payloads.get(path);
          const carrier = scan.compressedCarriers.get(path);
          if (scan.decodedStreams.has(path)) {
            recordDerivation(path);
          } else if (carrier !== undefined && input.include_compressed) {
            stage(
              path,
              "compressed",
              carrier,
              "compressed-passthrough",
              section.parent_logical_path,
            );
          } else if (
            payload !== undefined &&
            section.sub_volumes.length === 0
          ) {
            stage(
              path,
              "payload",
              payload,
              "raw-section",
              section.parent_logical_path,
              section.type_code === 0x10
                ? "application/vnd.microsoft.portable-executable"
                : null,
            );
          }
        }
      }
    }

    for (const omission of scan.omissions) {
      if (!includes(omission.logical_path)) continue;
      checkpoint();
      recordDerivation(omission.source_stream);
      gaps.push(omission);
    }
    if (scan.volumes.length === 0 && gaps.length === 0) {
      gap(
        "unparsed-region",
        selection.logical_path,
        selection.source_stream,
        { offset: selection.offset, length: selection.length },
        "No firmware volumes were mapped in the input image.",
      );
    }

    const unpublishedCount =
      unpublished.max_output_files + unpublished.max_output_bytes;
    const budgetSummary =
      unpublishedCount === 0
        ? undefined
        : summarizeUefiOutputBudget(
            input,
            unpublished,
            {
              max_output_files: candidateFiles,
              max_output_bytes: candidateBytes,
            },
            unpublishedBytes,
          );
    if (budgetSummary !== undefined) {
      const { primaryParameter, requiredValue, gapDetail, remediation } =
        budgetSummary;
      gap("output-budget", selection.logical_path, null, null, gapDetail, {
        limit: {
          ...parameterBudgetLimit(
            primaryParameter,
            UEFI_STAGING_BUDGETS[primaryParameter],
            input[primaryParameter],
          ),
          required_value: requiredValue,
        },
        remediation,
      });
    }

    const publication = await publishUefiFiles({
      outputDirectory: input.output_directory,
      operation: request.operation,
      entries: plan,
      resources: this.#resources,
      signal,
      checkpoint,
      buildResult: (outputRoot, files) =>
        uefiResultSchemas.extract_uefi_firmware.parse({
          parser: { name: "rea-uefi", version: UEFI_PROVIDER_IDENTITY.version },
          selection: {
            offset: selection.offset,
            length: selection.length,
            source_stream: selection.source_stream,
            target_kind: input.target.kind,
          },
          output_directory: outputRoot,
          coverage: gaps.some(({ kind }) => kind !== "pad-file")
            ? "partial"
            : "complete",
          files,
          derivations,
          extraction_gaps: gaps,
          diagnostics: `${scan.volumes.length} volumes mapped; ${derivations.length} stream derivation(s), ${gaps.length} gap(s); wrote ${files.length} file(s).`,
          published_bytes: files.reduce((total, file) => total + file.size, 0),
        }),
    });
    const { result } = publication;
    if (publication.failure !== undefined) {
      throw publication.failure.retainPartialObservation({
        kind: "uefi",
        result: ownedJsonValueSchema.parse(result),
        provenance: { path: input.path, sha256: imageSha256 },
      });
    }
    const budgetLimitation =
      budgetSummary === undefined ? [] : [budgetSummary.limitation];
    return createAnalysisExecution(result, UEFI_PROVIDER_IDENTITY, {
      subject: { path: input.path, sha256: imageSha256, format: "file" },
      locations: [{ kind: "artifact-path", path: input.path }],
      limitations: [
        ...budgetLimitation,
        ...(input.target.kind === "whole-image"
          ? scan.limitations
          : gaps
              // The budget limitation above stands for the aggregate fact.
              .filter(
                (entry) =>
                  entry.kind !== "pad-file" && entry.kind !== "output-budget",
              )
              .slice(0, UEFI_FIRMWARE_LIMITS.limitationLines)
              .map(({ detail }) => detail)),
      ],
    });
  }

  async #decodeStream(
    lzmaSession: UefiLzmaSession,
    payload: Buffer,
    format: UefiDecodeFormat,
    maxOutputBytes: number,
    signal: AbortSignal,
  ): Promise<UefiDecodeResult> {
    signal.throwIfAborted();
    if (format === "zlib") {
      try {
        const { buffer: bytes, consumedBytes } = nodeCodecResult(
          await inflateBounded(payload, {
            info: true,
            maxOutputLength: maxOutputBytes,
          }),
        );
        if (consumedBytes !== payload.length)
          return {
            ok: false,
            reason: "malformed",
            message: `AMD zlib stream used ${consumedBytes} of ${payload.length} declared compressed bytes.`,
          };
        return {
          ok: true,
          outcome: {
            bytes,
            decoderVersion: process.versions.zlib ?? "unknown",
            consumedBytes,
          },
        };
      } catch (cause: unknown) {
        const limit = hostRangeErrorKind(cause) === "host-capacity";
        return {
          ok: false,
          reason: limit ? "output-limit" : "decoder",
          message: limit
            ? `zlib output exceeds the configured or host buffer ceiling of ${maxOutputBytes} bytes: ${errorMessage(cause)}`
            : errorMessage(cause),
        };
      }
    }
    return lzmaSession.decode(payload, format, maxOutputBytes, signal);
  }
}
