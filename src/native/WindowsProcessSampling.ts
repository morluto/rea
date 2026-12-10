import { z } from "zod";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  type AnalysisResourceConstraintError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { isPeFormat, type BinaryTarget } from "../domain/binaryTargetTypes.js";
import { fixedNativeAllowance } from "../domain/native/nativeDeadlines.js";
import {
  aggregateWindowsProcessSamples,
  WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES,
  windowsProcessCpuTimesSchema,
  windowsProcessMemoryCountersSchema,
  windowsProcessSamplingInputSchema,
  type TimedWindowsProcessObservation,
  type WindowsProcessModuleObservation,
  type WindowsProcessSampleObservation,
  type WindowsProcessSamplingInput,
  type WindowsProcessSamplingResult,
} from "../domain/native/windowsProcessSampling.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { ExecFileOutputCancelledError } from "../process/ExecFileOutput.js";
import { waitForAbortableDelay } from "../process/ProviderDeadline.js";
import type { WindowsNativeAuthority } from "../windows/WindowsNativeLoader.js";
import {
  createWindowsProcessSampleRuntime,
  NativeWindowsCleanupError,
  type WindowsProcessSampleRuntime,
  type WindowsProcessSampleWorkerLauncher,
} from "./NativeWindowsProcessSampleRuntime.js";
import { NATIVE_WINDOWS_PROVIDER_IDENTITY } from "./NativeWindowsProviderIdentity.js";

const OPERATION = "sample_windows_process";
const PER_PROBE_TIMEOUT_MS = 30_000;
const OUTPUT_BUDGET_WEIGHT = 2;

const INITIAL_SELECTION_FIELDS = new Map<string, "pid">([
  ["pid-not-application", "pid"],
  ["target-mismatch", "pid"],
]);

/** Adapter-owned wire schema for raw `process_sample_snapshot` addon replies. */
const nativeThreadSchema = z.strictObject({
  tid: z.int().nonnegative(),
  creation_time: z.number().nullable(),
  kernel_time_ms: z.number().nonnegative().nullable(),
  user_time_ms: z.number().nonnegative().nullable(),
  name: z.string().nullable(),
});

const nativeModuleSchema = z.strictObject({
  path: z.string().nullable(),
  base_address: z.string().regex(/^0x[0-9a-f]+$/u),
  size_bytes: z.int().nonnegative().nullable(),
});

export const nativeWindowsProcessSampleSnapshotSchema = z.strictObject({
  pid: z.int().positive(),
  executable: z.string(),
  launch_time: z.number(),
  mapped_nt_path: z.string(),
  windows_directory: z.string().nullable(),
  memory: windowsProcessMemoryCountersSchema.nullable(),
  cpu: windowsProcessCpuTimesSchema.nullable(),
  handle_count: z.int().nonnegative().nullable(),
  gdi_object_count: z.int().nonnegative().nullable(),
  user_object_count: z.int().nonnegative().nullable(),
  total_threads: z.int().nonnegative().nullable(),
  threads_truncated: z.boolean(),
  threads: z.array(nativeThreadSchema),
  modules_available: z.boolean(),
  total_modules: z.int().nonnegative().nullable(),
  modules_truncated: z.boolean(),
  modules: z.array(nativeModuleSchema),
  process_exited: z.boolean().default(false),
  truncated: z.boolean(),
  gaps: z.array(z.string()),
});

export type NativeWindowsProcessSampleSnapshot = z.output<
  typeof nativeWindowsProcessSampleSnapshotSchema
>;

const nativeResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    result: nativeWindowsProcessSampleSnapshotSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
  }),
]);

/** Narrow probe seam so sampling aggregation, cancellation, and failure handling are unit-testable on any host. */
export type WindowsProcessSampleProbe = (
  request: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
) => Promise<unknown>;

const toDomainObservation = (
  raw: NativeWindowsProcessSampleSnapshot,
): WindowsProcessSampleObservation => ({
  pid: raw.pid,
  executable: raw.executable,
  launch_time: raw.launch_time,
  windows_directory: raw.windows_directory,
  memory: raw.memory,
  cpu: raw.cpu,
  handle_count: raw.handle_count,
  gdi_object_count: raw.gdi_object_count,
  user_object_count: raw.user_object_count,
  total_threads: raw.total_threads,
  threads_truncated: raw.threads_truncated,
  threads: raw.threads,
  modules_available: raw.modules_available,
  total_modules: raw.total_modules,
  modules_truncated: raw.modules_truncated,
  modules: raw.modules,
  process_exited: raw.process_exited,
  truncated: raw.truncated,
  gaps: raw.gaps,
});

const validateSnapshotIdentity = (
  snapshot: NativeWindowsProcessSampleSnapshot,
  target: BinaryTarget,
  input: WindowsProcessSamplingInput,
  establishedLaunchTime: number | undefined,
): AnalysisError | undefined => {
  if (
    snapshot.pid !== input.pid ||
    snapshot.executable !== target.path ||
    (establishedLaunchTime !== undefined &&
      snapshot.launch_time !== establishedLaunchTime)
  )
    return new AnalysisCapabilityUnavailableError(
      NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
      OPERATION,
      "Windows process sampler returned a different target process or executable identity",
    );
  return undefined;
};

const createOutputBudgetError = (
  requiredBytes: number,
): AnalysisResourceConstraintError =>
  parseLimitConstraint(
    OPERATION,
    "memory",
    decodeLimit(
      "windows-process-sample",
      `Windows process samples exceeded the fixed 64 MiB output budget (${String(WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES)} bytes). Reduce max_samples, max_threads, or max_modules, or disable include_threads / include_modules. This release has no runtime override.`,
      {
        name: "sample_windows_process_output_bytes",
        maximum: WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES,
        required: requiredBytes,
      },
    ),
    fixedNativeAllowance(
      "The Windows process sampling output allowance",
      "capture",
      WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES,
      "bytes",
    ),
  );

/** Keep caller cancellation observable through awaited worker cleanup without masking earlier failures. */
export const finalizeWindowsProcessSampling = (
  result: Result<WindowsProcessSamplingResult, AnalysisError>,
  signal?: AbortSignal,
): Result<WindowsProcessSamplingResult, AnalysisError> => {
  if (signal?.aborted === true && result.ok)
    return err(
      cancelledBy(OPERATION, signal).retainPartialObservation(result.value),
    );
  return result;
};

/** Sample an already-running Windows PE process read-only over a bounded interval. */
export const sampleWindowsProcess = async (
  target: BinaryTarget,
  parameters: unknown,
  options: {
    readonly environment?: Readonly<NodeJS.ProcessEnv>;
    readonly platform?: NodeJS.Platform;
    readonly signal?: AbortSignal | undefined;
    readonly getAuthority?: () => WindowsNativeAuthority;
    readonly launchWorker?: WindowsProcessSampleWorkerLauncher;
    readonly runtime?: WindowsProcessSampleRuntime;
    readonly probe?: WindowsProcessSampleProbe;
    readonly now?: () => number;
    readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Promise<Result<WindowsProcessSamplingResult, AnalysisError>> => {
  const parsed = windowsProcessSamplingInputSchema.safeParse(parameters);
  if (!parsed.success)
    return err(new AnalysisInputError(OPERATION, { cause: parsed.error }));
  const input = parsed.data;
  if (options.platform !== undefined && options.platform !== "win32")
    return err(
      new AnalysisCapabilityUnavailableError(
        NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
        OPERATION,
        "Windows read-only process sampling requires Windows.",
      ),
    );
  if (target.kind !== "executable" || !isPeFormat(target.format))
    return err(
      new AnalysisCapabilityUnavailableError(
        NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
        OPERATION,
        "Windows read-only process sampling requires an active PE executable target.",
      ),
    );
  if (options.signal?.aborted === true)
    return err(cancelledBy(OPERATION, options.signal));

  const ownedRuntime =
    options.probe === undefined && options.runtime === undefined
      ? createWindowsProcessSampleRuntime(
          options.environment ?? {},
          options.getAuthority,
          options.launchWorker,
        )
      : undefined;
  const activeRuntime = options.runtime ?? ownedRuntime;
  const probe: WindowsProcessSampleProbe =
    options.probe ?? activeRuntime!.probe;

  const clock = options.now ?? (() => performance.now());
  const delay = options.sleep ?? waitForAbortableDelay;
  const signal = options.signal;
  const isAborted = (): boolean => signal?.aborted === true;
  const cancelError = (cause?: unknown) =>
    cancelledBy(OPERATION, signal ?? carriedReason(cause));
  let windowStartedAt = clock();
  const remainingWindowMs = (): number =>
    Math.max(0, input.duration_ms - Math.max(0, clock() - windowStartedAt));

  const timedSamples: TimedWindowsProcessObservation[] = [];
  let finalModuleObservation: WindowsProcessModuleObservation | undefined;
  let launchTime: number | undefined;
  let mappedNtPath: string | undefined;
  let accumulatedBytes = 0;
  let exitedDuringSampling = false;
  const extraGaps: string[] = [];
  let extraTruncated = false;

  const buildReport = (): WindowsProcessSamplingResult =>
    aggregateWindowsProcessSamples({
      targetSha256: target.sha256,
      input,
      timedSamples,
      exitedDuringSampling,
      ...(finalModuleObservation === undefined
        ? {}
        : { finalModuleObservation }),
      extraGaps,
      extraTruncated,
    });

  const invokeProbe = async (
    includeThreads: boolean,
    includeModules: boolean,
  ): Promise<
    Result<
      NativeWindowsProcessSampleSnapshot,
      { readonly error: AnalysisError; readonly exited?: boolean }
    >
  > => {
    try {
      const raw = await probe(
        {
          pid: input.pid,
          executable: target.path,
          sha256: target.sha256,
          ...(launchTime === undefined ? {} : { launch_time: launchTime }),
          ...(mappedNtPath === undefined
            ? {}
            : { mapped_nt_path: mappedNtPath }),
          include_threads: includeThreads,
          include_modules: includeModules,
          max_threads: input.max_threads,
          max_modules: input.max_modules,
          timeout_ms: PER_PROBE_TIMEOUT_MS,
        },
        signal,
      );
      const response = nativeResponseSchema.parse(raw);
      if (!response.ok) {
        if (launchTime !== undefined && response.code === "pid-not-application")
          return err({
            exited: true,
            error: new AnalysisCapabilityUnavailableError(
              NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
              OPERATION,
              `${response.code}: ${response.message}`,
              { userMessage: response.message },
            ),
          });
        const field = INITIAL_SELECTION_FIELDS.get(response.code);
        if (launchTime === undefined && field !== undefined)
          return err({
            error: new AnalysisInputError(
              OPERATION,
              { userMessage: response.message },
              [
                {
                  path: [field],
                  reason: "invalid_value",
                  message: `${response.code}: ${response.message}`,
                },
              ],
            ),
          });
        return err({
          error: new AnalysisCapabilityUnavailableError(
            NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
            OPERATION,
            `${response.code}: ${response.message}`,
            { userMessage: response.message },
          ),
        });
      }
      const identityError = validateSnapshotIdentity(
        response.result,
        target,
        input,
        launchTime,
      );
      if (identityError !== undefined) return err({ error: identityError });
      const sampleBytes =
        OUTPUT_BUDGET_WEIGHT *
        Buffer.byteLength(JSON.stringify(response.result));
      if (
        accumulatedBytes + sampleBytes >
        WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES
      )
        return err({
          error: createOutputBudgetError(accumulatedBytes + sampleBytes),
        });
      accumulatedBytes += sampleBytes;
      launchTime ??= response.result.launch_time;
      mappedNtPath ??= response.result.mapped_nt_path;
      return ok(response.result);
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) return err({ error: cause });
      if (cause instanceof ExecFileOutputCancelledError)
        return err({
          error: cancelledBy(
            OPERATION,
            signal?.aborted === true && cause.cause === signal.reason
              ? signal
              : carriedReason(cause.cause),
          ),
        });
      return err({
        error: new ProviderAdapterError(
          NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
          OPERATION,
          {
            cause,
            diagnostics: {
              reason: errorMessage(cause),
              remediation:
                "Verify the bundled Windows native controls with processSample and protocolStdin support and matching user privileges for the selected PID.",
            },
          },
        ),
      });
    }
  };

  const runSampling = async (): Promise<
    Result<WindowsProcessSamplingResult, AnalysisError>
  > => {
    // Sample 0 (always collects initial module inventory when include_modules is true).
    // Anchor the measurement window to the first observation so initial worker startup
    // and target SHA-256 verification never consume the sampling duration.
    const initialProbe = await invokeProbe(
      input.include_threads,
      input.include_modules,
    );
    if (!initialProbe.ok) return err(initialProbe.error.error);
    windowStartedAt = clock();
    timedSamples.push({
      elapsedMs: 0,
      observation: toDomainObservation(initialProbe.value),
    });
    if (initialProbe.value.process_exited) exitedDuringSampling = true;

    if (isAborted()) {
      extraTruncated = true;
      extraGaps.push("Sampling was cancelled after the initial snapshot");
      return err(cancelError().retainPartialObservation(buildReport()));
    }

    // Subsequent interval samples until duration_ms, max_samples, or observed process exit.
    while (input.duration_ms > 0 && !exitedDuringSampling) {
      if (timedSamples.length >= input.max_samples) {
        const remaining = remainingWindowMs();
        if (remaining > 0) {
          extraTruncated = true;
          extraGaps.push(
            `Sampling stopped at max_samples (${String(input.max_samples)}) before duration_ms (${String(input.duration_ms)} ms) elapsed; raise max_samples or interval_ms to span the full duration`,
          );
        }
        break;
      }
      const remainingMs = remainingWindowMs();
      if (remainingMs <= 0) break;
      const sleepMs = Math.min(input.interval_ms, remainingMs);
      try {
        await delay(sleepMs, signal);
      } catch (cause: unknown) {
        extraTruncated = true;
        extraGaps.push(
          `Sampling was cancelled after ${String(timedSamples.length)} sample(s)`,
        );
        return err(cancelError(cause).retainPartialObservation(buildReport()));
      }
      if (isAborted()) {
        extraTruncated = true;
        extraGaps.push(
          `Sampling was cancelled after ${String(timedSamples.length)} sample(s)`,
        );
        return err(cancelError().retainPartialObservation(buildReport()));
      }

      const willBeFinal =
        timedSamples.length + 1 >= input.max_samples ||
        remainingWindowMs() <= 0;
      const nextProbe = await invokeProbe(
        input.include_threads,
        input.include_modules && willBeFinal,
      );
      if (!nextProbe.ok) {
        if (nextProbe.error.exited === true) {
          exitedDuringSampling = true;
          extraTruncated = true;
          extraGaps.push(
            `Selected process exited during sampling after ${String(timedSamples.length)} sample(s)`,
          );
          break;
        }
        extraTruncated = true;
        extraGaps.push(nextProbe.error.error.message);
        return err(
          nextProbe.error.error.retainPartialObservation(buildReport()),
        );
      }
      timedSamples.push({
        elapsedMs: Math.max(0, clock() - windowStartedAt),
        observation: toDomainObservation(nextProbe.value),
      });
      if (nextProbe.value.process_exited) {
        exitedDuringSampling = true;
        break;
      }
      if (isAborted()) {
        extraTruncated = true;
        extraGaps.push(
          `Sampling was cancelled after ${String(timedSamples.length)} sample(s)`,
        );
        return err(cancelError().retainPartialObservation(buildReport()));
      }
    }

    // If the loop ended after a non-module sample (e.g., an intermediate probe finished
    // right after duration_ms elapsed), collect ONLY the final module inventory in a
    // separate observation without overwriting or discarding any collected interval sample.
    const finalSample = timedSamples[timedSamples.length - 1]!;
    if (
      input.include_modules &&
      timedSamples.length > 1 &&
      !exitedDuringSampling &&
      !finalSample.observation.modules_available &&
      initialProbe.value.modules_available
    ) {
      if (isAborted()) {
        extraTruncated = true;
        extraGaps.push(
          "Sampling was cancelled before final module delta enumeration",
        );
        return err(cancelError().retainPartialObservation(buildReport()));
      }
      const finalModProbe = await invokeProbe(false, true);
      if (!finalModProbe.ok) {
        if (finalModProbe.error.exited === true) {
          exitedDuringSampling = true;
          extraTruncated = true;
          extraGaps.push(
            "Selected process exited before final module delta enumeration",
          );
        } else {
          extraTruncated = true;
          extraGaps.push(finalModProbe.error.error.message);
          return err(
            finalModProbe.error.error.retainPartialObservation(buildReport()),
          );
        }
      } else {
        if (finalModProbe.value.process_exited) exitedDuringSampling = true;
        finalModuleObservation = {
          available: finalModProbe.value.modules_available,
          total: finalModProbe.value.total_modules,
          truncated: finalModProbe.value.modules_truncated,
          modules: finalModProbe.value.modules,
          windows_directory: finalModProbe.value.windows_directory,
          gaps: finalModProbe.value.gaps,
        };
        if (isAborted()) {
          extraTruncated = true;
          extraGaps.push(
            "Sampling was cancelled after final module delta enumeration",
          );
          return err(cancelError().retainPartialObservation(buildReport()));
        }
      }
    }

    if (
      input.duration_ms > 0 &&
      timedSamples.length < 2 &&
      !exitedDuringSampling
    ) {
      extraTruncated = true;
      extraGaps.push(
        "Only 1 sample was collected before the requested sampling window ended; interval deltas could not be measured",
      );
    }

    const report = buildReport();
    return isAborted()
      ? err(cancelError().retainPartialObservation(report))
      : ok(report);
  };

  let result = await runSampling();
  if (ownedRuntime !== undefined) {
    try {
      await ownedRuntime.close();
    } catch (cause: unknown) {
      result = finalizeWindowsProcessSampling(result, signal);
      const cleanup = new NativeWindowsCleanupError(
        [{ runtime: ownedRuntime, cause }],
        OPERATION,
        result.ok ? result.value : undefined,
      );
      return result.ok
        ? err(cleanup)
        : err(
            analysisErrorWithCleanupDependencies(
              result.error,
              cleanup,
              OPERATION,
            ),
          );
    }
  }
  return finalizeWindowsProcessSampling(result, signal);
};
