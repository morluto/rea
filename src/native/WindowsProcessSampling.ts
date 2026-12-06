import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { isPeFormat, type BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  aggregateWindowsProcessSamples,
  WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES,
  windowsProcessSampleNativeResponseSchema,
  windowsProcessSamplingInputSchema,
  type TimedWindowsProcessSnapshot,
  type WindowsProcessSampleSnapshot,
  type WindowsProcessSamplingInput,
  type WindowsProcessSamplingResult,
} from "../domain/native/windowsProcessSampling.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { waitForAbortableDelay } from "../process/ProviderDeadline.js";
import {
  requireWindowsNativeAuthority,
  WindowsNativeAuthorityUnavailableError,
  type WindowsNativeAuthority,
} from "../windows/WindowsNativeLoader.js";
import { NATIVE_WINDOWS_PROVIDER_IDENTITY } from "./NativeWindowsProviderIdentity.js";

const OPERATION = "sample_windows_process";
const PER_PROBE_TIMEOUT_MS = 30_000;
const OUTPUT_BUDGET_WEIGHT = 2;

const INITIAL_SELECTION_FIELDS = new Map<string, "pid">([
  ["pid-not-application", "pid"],
  ["target-mismatch", "pid"],
]);

/** Narrow probe seam so sampling aggregation, cancellation, and failure handling are unit-testable on any host. */
export type WindowsProcessSampleProbe = (
  request: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

const resolveProcessSampleProbe = (
  getAuthority?: () => WindowsNativeAuthority,
): Result<WindowsProcessSampleProbe, AnalysisError> => {
  let authority: WindowsNativeAuthority;
  try {
    authority = (getAuthority ?? requireWindowsNativeAuthority)();
  } catch (cause: unknown) {
    if (cause instanceof WindowsNativeAuthorityUnavailableError)
      return err(
        new AnalysisCapabilityUnavailableError(
          NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
          OPERATION,
          cause.message,
          {
            cause,
            userMessage: cause.message,
            ...(cause.remediationAction === undefined
              ? {}
              : { remediationAction: cause.remediationAction }),
          },
        ),
      );
    return err(
      new ProviderAdapterError(NATIVE_WINDOWS_PROVIDER_IDENTITY.id, OPERATION, {
        cause,
      }),
    );
  }
  if (authority.inspection.processSample !== true)
    return err(
      new AnalysisCapabilityUnavailableError(
        NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
        OPERATION,
        "The loaded Windows native addon does not support read-only process sampling (processSample unavailable or older addon).",
        {
          userMessage:
            "Windows read-only process sampling is unavailable in the loaded Windows native controls.",
          remediationAction:
            "Install or build the matching current Windows x64 REA native controls with processSample support.",
        },
      ),
    );
  return ok(async (request) =>
    Promise.resolve(authority.call("process_sample_snapshot", [request])),
  );
};

const validateSnapshotIdentity = (
  snapshot: WindowsProcessSampleSnapshot,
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

/** Sample an already-running Windows PE process read-only over a bounded interval. */
export const sampleWindowsProcess = async (
  target: BinaryTarget,
  parameters: unknown,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly signal?: AbortSignal | undefined;
    readonly getAuthority?: () => WindowsNativeAuthority;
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

  let probe = options.probe;
  if (probe === undefined) {
    const resolved = resolveProcessSampleProbe(options.getAuthority);
    if (!resolved.ok) return resolved;
    probe = resolved.value;
  }

  const clock = options.now ?? (() => performance.now());
  const delay = options.sleep ?? waitForAbortableDelay;
  const signal = options.signal;
  const isAborted = (): boolean => signal?.aborted === true;
  const cancelError = (cause?: unknown) =>
    cancelledBy(OPERATION, signal ?? carriedReason(cause));
  const startedAt = clock();
  const remainingWindowMs = (): number =>
    Math.max(0, input.duration_ms - Math.max(0, clock() - startedAt));

  const timedSamples: TimedWindowsProcessSnapshot[] = [];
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
      extraGaps,
      extraTruncated,
    });

  const invokeProbe = async (
    includeModules: boolean,
  ): Promise<
    Result<
      WindowsProcessSampleSnapshot,
      { readonly error: AnalysisError; readonly exited?: boolean }
    >
  > => {
    try {
      const raw = await probe({
        pid: input.pid,
        executable: target.path,
        sha256: target.sha256,
        ...(launchTime === undefined ? {} : { launch_time: launchTime }),
        ...(mappedNtPath === undefined ? {} : { mapped_nt_path: mappedNtPath }),
        include_threads: input.include_threads,
        include_modules: includeModules,
        max_threads: input.max_threads,
        max_modules: input.max_modules,
        timeout_ms: PER_PROBE_TIMEOUT_MS,
      });
      const response = windowsProcessSampleNativeResponseSchema.parse(raw);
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
          error: new AnalysisCapabilityUnavailableError(
            NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
            OPERATION,
            `Windows process samples exceeded the fixed 64 MiB output budget (${String(WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES)} bytes). Reduce max_samples, max_threads, or max_modules.`,
            {
              userMessage: `Windows process samples exceeded the fixed 64 MiB output budget (${String(WINDOWS_PROCESS_SAMPLE_OUTPUT_BUDGET_BYTES)} bytes).`,
              remediationAction:
                "Reduce max_samples, max_threads, or max_modules, or disable include_threads / include_modules, then retry.",
            },
          ),
        });
      accumulatedBytes += sampleBytes;
      launchTime ??= response.result.launch_time;
      mappedNtPath ??= response.result.mapped_nt_path;
      return ok(response.result);
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) return err({ error: cause });
      return err({
        error: new ProviderAdapterError(
          NATIVE_WINDOWS_PROVIDER_IDENTITY.id,
          OPERATION,
          {
            cause,
            diagnostics: {
              reason: errorMessage(cause),
              remediation:
                "Verify the bundled Windows native controls with processSample support and matching user privileges for the selected PID.",
            },
          },
        ),
      });
    }
  };

  // Sample 0 (always collects initial module inventory when include_modules is true).
  const initialProbe = await invokeProbe(input.include_modules);
  if (!initialProbe.ok) return err(initialProbe.error.error);
  timedSamples.push({
    elapsedMs: Math.max(0, clock() - startedAt),
    snapshot: initialProbe.value,
  });

  if (isAborted()) {
    extraTruncated = true;
    extraGaps.push("Sampling was cancelled after the initial snapshot");
    return err(cancelError().retainPartialObservation(buildReport()));
  }

  // Subsequent interval samples until duration_ms or max_samples is reached.
  while (input.duration_ms > 0) {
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
      timedSamples.length + 1 >= input.max_samples || remainingWindowMs() <= 0;
    const nextProbe = await invokeProbe(input.include_modules && willBeFinal);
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
      return err(nextProbe.error.error.retainPartialObservation(buildReport()));
    }
    timedSamples.push({
      elapsedMs: Math.max(0, clock() - startedAt),
      snapshot: nextProbe.value,
    });
    if (isAborted()) {
      extraTruncated = true;
      extraGaps.push(
        `Sampling was cancelled after ${String(timedSamples.length)} sample(s)`,
      );
      return err(cancelError().retainPartialObservation(buildReport()));
    }
  }

  // If the loop exited early (e.g., max_samples reached on an intermediate sample where
  // modules weren't re-enumerated, or clock jitter left the final sample without modules),
  // ensure final module snapshot was captured when include_modules is true and we took >1 sample
  // and process did not exit.
  const finalSample = timedSamples[timedSamples.length - 1]!;
  if (
    input.include_modules &&
    timedSamples.length > 1 &&
    !exitedDuringSampling &&
    !finalSample.snapshot.modules_available &&
    initialProbe.value.modules_available
  ) {
    const finalModProbe = await invokeProbe(true);
    if (finalModProbe.ok) {
      timedSamples[timedSamples.length - 1] = {
        elapsedMs: Math.max(finalSample.elapsedMs, clock() - startedAt),
        snapshot: finalModProbe.value,
      };
    } else if (finalModProbe.error.exited === true) {
      exitedDuringSampling = true;
      extraTruncated = true;
      extraGaps.push(
        "Selected process exited before final module delta enumeration",
      );
    } else {
      extraTruncated = true;
      extraGaps.push(
        `Final module delta enumeration failed: ${finalModProbe.error.error.message}`,
      );
    }
  }

  return ok(buildReport());
};
