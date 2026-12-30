import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import { producerLimitControl } from "../producerResourceLimits.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";

export const WINDOWS_PROCESS_SAMPLE_MAX_DURATION_MS = 180_000;
export const WINDOWS_PROCESS_SAMPLE_MIN_INTERVAL_MS = 50;
export const WINDOWS_PROCESS_SAMPLE_MAX_INTERVAL_MS = 60_000;
export const WINDOWS_PROCESS_SAMPLE_MAX_SAMPLES = 1_000;
export const WINDOWS_PROCESS_SAMPLE_MAX_THREADS = 4_096;
export const WINDOWS_PROCESS_SAMPLE_MAX_MODULES = 4_096;
const WINDOWS_PROCESS_SAMPLE_DEFAULT_OUTPUT_BYTES = 64 * 1024 * 1024;
const WINDOWS_PROCESS_SAMPLE_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

export const windowsProcessSamplingInputSchema = z.strictObject({
  pid: z
    .int()
    .positive()
    .max(0xffffffff)
    .describe("Existing Windows process ID to sample (1..4294967295)."),
  duration_ms: z
    .int()
    .min(0)
    .max(WINDOWS_PROCESS_SAMPLE_MAX_DURATION_MS)
    .default(2_000)
    .describe(
      "Total sampling window in milliseconds (0 takes a single point-in-time snapshot; max 180000 ms).",
    ),
  interval_ms: z
    .int()
    .min(WINDOWS_PROCESS_SAMPLE_MIN_INTERVAL_MS)
    .max(WINDOWS_PROCESS_SAMPLE_MAX_INTERVAL_MS)
    .default(250)
    .describe(
      "Interval between consecutive samples in milliseconds (50..60000).",
    ),
  max_samples: z
    .int()
    .positive()
    .max(WINDOWS_PROCESS_SAMPLE_MAX_SAMPLES)
    .default(100)
    .describe(
      "Maximum number of interval samples retained (1..1000). Raise to retain longer fine-grained runs.",
    ),
  max_threads: z
    .int()
    .positive()
    .max(WINDOWS_PROCESS_SAMPLE_MAX_THREADS)
    .default(256)
    .describe(
      "Maximum number of threads retained per snapshot and summary (1..4096).",
    ),
  max_modules: z
    .int()
    .positive()
    .max(WINDOWS_PROCESS_SAMPLE_MAX_MODULES)
    .default(512)
    .describe(
      "Maximum number of loaded modules retained in start/end snapshots (1..4096).",
    ),
  include_threads: z
    .boolean()
    .default(true)
    .describe(
      "Enumerate process threads (Toolhelp + GetThreadTimes + GetThreadDescription) for per-thread CPU deltas and thread-pool settle analysis.",
    ),
  include_modules: z
    .boolean()
    .default(true)
    .describe(
      "Enumerate loaded modules and their backing-file paths at start and end to classify system vs third-party DLLs and load/unload deltas.",
    ),
  producer_limits: z
    .strictObject({
      output_bytes: z
        .int()
        .positive()
        .max(WINDOWS_PROCESS_SAMPLE_MAX_OUTPUT_BYTES)
        .optional(),
    })
    .optional()
    .describe(
      "Per-call cumulative sampling output budget. output_bytes bounds the weighted sum of collected sample snapshots (default 64 MiB, maximum 256 MiB); omitted fields keep defaults and changes apply on this call. It does not raise the fixed 64 MiB per-reply worker protocol limit or transport limits.",
    ),
});

export type WindowsProcessSamplingInput = z.output<
  typeof windowsProcessSamplingInputSchema
>;

export const windowsProcessSampleOutputLimit = (
  input: WindowsProcessSamplingInput,
) =>
  producerLimitControl(
    "output_bytes",
    input.producer_limits?.output_bytes ??
      WINDOWS_PROCESS_SAMPLE_DEFAULT_OUTPUT_BYTES,
    WINDOWS_PROCESS_SAMPLE_DEFAULT_OUTPUT_BYTES,
    WINDOWS_PROCESS_SAMPLE_MAX_OUTPUT_BYTES,
  );

export const windowsProcessMemoryCountersSchema = z.strictObject({
  private_usage_bytes: z.int().nonnegative(),
  working_set_bytes: z.int().nonnegative(),
  peak_working_set_bytes: z.int().nonnegative(),
  pagefile_usage_bytes: z.int().nonnegative(),
  page_fault_count: z.int().nonnegative(),
});

export const windowsProcessCpuTimesSchema = z.strictObject({
  kernel_time_ms: z.number().nonnegative(),
  user_time_ms: z.number().nonnegative(),
});

export const windowsModuleClassificationSchema = z.enum([
  "system",
  "target-directory",
  "third-party",
  "unknown",
]);
export type WindowsModuleClassification = z.infer<
  typeof windowsModuleClassificationSchema
>;

export const windowsProcessClassifiedModuleSchema = z.strictObject({
  path: z.string().nullable(),
  base_address: z.string().regex(/^0x[0-9a-f]+$/u),
  size_bytes: z.int().nonnegative().nullable(),
  classification: windowsModuleClassificationSchema,
});

export const windowsProcessThreadSummarySchema = z.strictObject({
  tid: z.int().nonnegative(),
  name: z.string().nullable(),
  first_seen_ms: z.number().nonnegative(),
  last_seen_ms: z.number().nonnegative(),
  alive_at_end: z.boolean(),
  kernel_delta_ms: z.number().nonnegative().nullable(),
  user_delta_ms: z.number().nonnegative().nullable(),
  total_cpu_delta_ms: z.number().nonnegative().nullable(),
  total_cpu_end_ms: z.number().nonnegative().nullable(),
  cpu_percent: z.number().nonnegative().nullable(),
});

export const windowsProcessIntervalSampleSchema = z.strictObject({
  index: z.int().nonnegative(),
  elapsed_ms: z.number().nonnegative(),
  memory: windowsProcessMemoryCountersSchema.nullable(),
  cpu: windowsProcessCpuTimesSchema.nullable(),
  handle_count: z.int().nonnegative().nullable(),
  gdi_object_count: z.int().nonnegative().nullable(),
  user_object_count: z.int().nonnegative().nullable(),
  thread_count: z.int().nonnegative().nullable(),
});

export const windowsProcessSamplingResultSchema = z.strictObject({
  target_sha256: z.string(),
  process: z.strictObject({
    pid: z.int().positive(),
    executable: z.string(),
    launch_time: z.number(),
    exited_during_sampling: z.boolean(),
  }),
  sampling: z.strictObject({
    requested_duration_ms: z.int().nonnegative(),
    interval_ms: z.int().positive(),
    elapsed_ms: z.number().nonnegative(),
    sample_count: z.int().positive(),
    max_samples: z.int().positive(),
    max_threads: z.int().positive(),
    max_modules: z.int().positive(),
  }),
  memory_summary: z.strictObject({
    initial_private_bytes: z.int().nonnegative().nullable(),
    peak_private_bytes: z.int().nonnegative().nullable(),
    final_private_bytes: z.int().nonnegative().nullable(),
    private_delta_bytes: z.int().nullable(),
    private_receded_from_peak_bytes: z.int().nonnegative().nullable(),
    initial_working_set_bytes: z.int().nonnegative().nullable(),
    peak_working_set_bytes: z.int().nonnegative().nullable(),
    final_working_set_bytes: z.int().nonnegative().nullable(),
    working_set_delta_bytes: z.int().nullable(),
    working_set_receded_from_peak_bytes: z.int().nonnegative().nullable(),
    peak_reported_working_set_bytes: z.int().nonnegative().nullable(),
  }),
  cpu_summary: z.strictObject({
    kernel_delta_ms: z.number().nonnegative().nullable(),
    user_delta_ms: z.number().nonnegative().nullable(),
    total_cpu_delta_ms: z.number().nonnegative().nullable(),
    average_cpu_percent: z.number().nonnegative().nullable(),
  }),
  resource_summary: z.strictObject({
    initial_handles: z.int().nonnegative().nullable(),
    peak_handles: z.int().nonnegative().nullable(),
    final_handles: z.int().nonnegative().nullable(),
    handles_delta: z.int().nullable(),
    initial_gdi_objects: z.int().nonnegative().nullable(),
    peak_gdi_objects: z.int().nonnegative().nullable(),
    final_gdi_objects: z.int().nonnegative().nullable(),
    gdi_objects_delta: z.int().nullable(),
    initial_user_objects: z.int().nonnegative().nullable(),
    peak_user_objects: z.int().nonnegative().nullable(),
    final_user_objects: z.int().nonnegative().nullable(),
    user_objects_delta: z.int().nullable(),
    initial_threads: z.int().nonnegative().nullable(),
    peak_threads: z.int().nonnegative().nullable(),
    final_threads: z.int().nonnegative().nullable(),
    threads_delta: z.int().nullable(),
    threads_receded_from_peak: z.int().nonnegative().nullable(),
  }),
  threads: z.strictObject({
    enabled: z.boolean(),
    total_observed: z.int().nonnegative().nullable(),
    retained: z.int().nonnegative(),
    truncated: z.boolean(),
    items: z.array(windowsProcessThreadSummarySchema),
  }),
  modules: z.strictObject({
    enabled: z.boolean(),
    available: z.boolean(),
    initial_total: z.int().nonnegative().nullable(),
    final_total: z.int().nonnegative().nullable(),
    retained: z.int().nonnegative(),
    truncated: z.boolean(),
    third_party_count: z.int().nonnegative(),
    items: z.array(windowsProcessClassifiedModuleSchema),
    loaded_during_sampling: z.array(windowsProcessClassifiedModuleSchema),
    unloaded_during_sampling: z.array(windowsProcessClassifiedModuleSchema),
  }),
  samples: z.array(windowsProcessIntervalSampleSchema),
  coverage: knownCoverageStatusSchema,
  truncated: z.boolean(),
  gaps: z.array(z.string()),
  limitations: z.array(z.string()),
});

export type WindowsProcessSamplingResult = z.infer<
  typeof windowsProcessSamplingResultSchema
>;

export interface WindowsProcessObservedThread {
  readonly tid: number;
  readonly creation_time: number | null;
  readonly kernel_time_ms: number | null;
  readonly user_time_ms: number | null;
  readonly name: string | null;
}

export interface WindowsProcessObservedModule {
  readonly path: string | null;
  readonly base_address: string;
  readonly size_bytes: number | null;
}

export interface WindowsProcessModuleObservation {
  readonly available: boolean;
  readonly total: number | null;
  readonly truncated: boolean;
  readonly modules: readonly WindowsProcessObservedModule[];
  readonly windows_directory: string | null;
  readonly gaps?: readonly string[];
}

export interface WindowsProcessSampleObservation {
  readonly pid: number;
  readonly executable: string;
  readonly launch_time: number;
  readonly windows_directory: string | null;
  readonly memory: z.infer<typeof windowsProcessMemoryCountersSchema> | null;
  readonly cpu: z.infer<typeof windowsProcessCpuTimesSchema> | null;
  readonly handle_count: number | null;
  readonly gdi_object_count: number | null;
  readonly user_object_count: number | null;
  readonly total_threads: number | null;
  readonly threads_truncated: boolean;
  readonly threads: readonly WindowsProcessObservedThread[];
  readonly modules_available: boolean;
  readonly total_modules: number | null;
  readonly modules_truncated: boolean;
  readonly modules: readonly WindowsProcessObservedModule[];
  readonly process_exited: boolean;
  readonly truncated: boolean;
  readonly gaps: readonly string[];
}

export interface TimedWindowsProcessObservation {
  readonly elapsedMs: number;
  readonly observation: WindowsProcessSampleObservation;
}

const normalizeWindowsPath = (raw: string): string => {
  let normalized = raw.trim().replaceAll("/", "\\");
  if (normalized.startsWith("\\\\?\\UNC\\"))
    normalized = `\\\\${normalized.slice(8)}`;
  else if (normalized.startsWith("\\\\?\\")) normalized = normalized.slice(4);
  return normalized.toLowerCase();
};

const directoryPrefix = (raw: string): string | null => {
  const normalized = normalizeWindowsPath(raw).replace(/\\+$/u, "");
  return normalized.length === 0 ? null : `${normalized}\\`;
};

const parentDirectoryPrefix = (filePath: string): string | null => {
  const normalized = normalizeWindowsPath(filePath);
  const slash = normalized.lastIndexOf("\\");
  if (slash <= 0) return null;
  return normalized.slice(0, slash + 1);
};

export const classifyWindowsModule = (
  modulePath: string | null,
  executablePath: string,
  windowsDirectory: string | null,
): WindowsModuleClassification => {
  if (modulePath === null) return "unknown";
  const normalized = normalizeWindowsPath(modulePath);
  if (normalized.length === 0) return "unknown";
  const winPrefix =
    windowsDirectory === null ? null : directoryPrefix(windowsDirectory);
  if (winPrefix !== null && normalized.startsWith(winPrefix)) return "system";
  const targetPrefix = parentDirectoryPrefix(executablePath);
  if (targetPrefix !== null && normalized.startsWith(targetPrefix))
    return "target-directory";
  return "third-party";
};

const round3 = (value: number): number => Math.round(value * 1_000) / 1_000;

interface CounterSeriesStats {
  readonly initial: number | null;
  readonly peak: number | null;
  readonly final: number | null;
  readonly delta: number | null;
  readonly recededFromPeak: number | null;
}

const summarizeCounterSeries = (
  values: readonly (number | null)[],
): CounterSeriesStats => {
  if (values.length === 0)
    return {
      initial: null,
      peak: null,
      final: null,
      delta: null,
      recededFromPeak: null,
    };
  const initial = values[0] ?? null;
  const final = values[values.length - 1] ?? null;
  let peak: number | null = null;
  for (const value of values) {
    if (value !== null && (peak === null || value > peak)) peak = value;
  }
  return {
    initial,
    peak,
    final,
    delta: initial !== null && final !== null ? final - initial : null,
    recededFromPeak:
      peak !== null && final !== null ? Math.max(0, peak - final) : null,
  };
};

const sortModules = (
  items: readonly z.infer<typeof windowsProcessClassifiedModuleSchema>[],
) =>
  [...items].sort(
    (left, right) =>
      compareUnicodeCodePoints(
        (left.path ?? "").toLowerCase(),
        (right.path ?? "").toLowerCase(),
      ) || compareUnicodeCodePoints(left.base_address, right.base_address),
  );

const moduleIdentityKey = (item: {
  readonly path: string | null;
  readonly base_address: string;
}): string | null =>
  item.path === null
    ? null
    : `${normalizeWindowsPath(item.path)}@${item.base_address}`;

export const aggregateWindowsProcessSamples = (args: {
  readonly targetSha256: string;
  readonly input: WindowsProcessSamplingInput;
  readonly timedSamples: readonly TimedWindowsProcessObservation[];
  readonly exitedDuringSampling: boolean;
  readonly finalModuleObservation?: WindowsProcessModuleObservation;
  readonly extraGaps?: readonly string[];
  readonly extraTruncated?: boolean;
}): WindowsProcessSamplingResult => {
  const {
    targetSha256,
    input,
    timedSamples,
    exitedDuringSampling,
    finalModuleObservation,
    extraGaps = [],
    extraTruncated = false,
  } = args;
  const first = timedSamples[0]!;
  const last = timedSamples[timedSamples.length - 1]!;
  const elapsedMs = round3(Math.max(0, last.elapsedMs - first.elapsedMs));
  const observedExit =
    exitedDuringSampling ||
    timedSamples.some((entry) => entry.observation.process_exited);

  const gapSet = new Set<string>();
  const gaps: string[] = [];
  const addGap = (message: string) => {
    if (gapSet.has(message)) return;
    gapSet.add(message);
    gaps.push(message);
  };
  let truncated = extraTruncated;
  for (const entry of timedSamples) {
    if (entry.observation.truncated) truncated = true;
    for (const gap of entry.observation.gaps) addGap(gap);
  }
  if (finalModuleObservation !== undefined) {
    if (finalModuleObservation.truncated) truncated = true;
    for (const gap of finalModuleObservation.gaps ?? []) addGap(gap);
  }
  for (const gap of extraGaps) addGap(gap);

  const privateStats = summarizeCounterSeries(
    timedSamples.map((s) => s.observation.memory?.private_usage_bytes ?? null),
  );
  const wsStats = summarizeCounterSeries(
    timedSamples.map((s) => s.observation.memory?.working_set_bytes ?? null),
  );
  const peakReportedWs = summarizeCounterSeries(
    timedSamples.map(
      (s) => s.observation.memory?.peak_working_set_bytes ?? null,
    ),
  ).peak;

  let kernelDeltaMs: number | null = null;
  let userDeltaMs: number | null = null;
  let totalCpuDeltaMs: number | null = null;
  let averageCpuPercent: number | null = null;
  const firstCpu = first.observation.cpu;
  const lastCpu = last.observation.cpu;
  if (timedSamples.length === 1) {
    if (firstCpu !== null) {
      kernelDeltaMs = 0;
      userDeltaMs = 0;
      totalCpuDeltaMs = 0;
    }
    averageCpuPercent = null;
  } else if (firstCpu !== null && lastCpu !== null) {
    kernelDeltaMs = round3(
      Math.max(0, lastCpu.kernel_time_ms - firstCpu.kernel_time_ms),
    );
    userDeltaMs = round3(
      Math.max(0, lastCpu.user_time_ms - firstCpu.user_time_ms),
    );
    totalCpuDeltaMs = round3(kernelDeltaMs + userDeltaMs);
    averageCpuPercent =
      elapsedMs > 0 ? round3((totalCpuDeltaMs / elapsedMs) * 100) : null;
  }

  const handleStats = summarizeCounterSeries(
    timedSamples.map((s) => s.observation.handle_count),
  );
  const gdiStats = summarizeCounterSeries(
    timedSamples.map((s) => s.observation.gdi_object_count),
  );
  const userStats = summarizeCounterSeries(
    timedSamples.map((s) => s.observation.user_object_count),
  );
  const threadStats = summarizeCounterSeries(
    timedSamples.map((s) => s.observation.total_threads),
  );

  interface ThreadTracker {
    readonly tid: number;
    name: string | null;
    readonly firstSeenMs: number;
    lastSeenMs: number;
    readonly firstKernelMs: number | null;
    readonly firstUserMs: number | null;
    lastKernelMs: number | null;
    lastUserMs: number | null;
    aliveAtEnd: boolean;
  }
  const trackedThreads = new Map<string, ThreadTracker>();
  let threadsTruncated = false;
  const lastSampleIndex = timedSamples.length - 1;
  const maxTrackedThreads = input.max_threads;
  let observedThreadKeys = 0;
  const seenThreadKeys = new Set<string>();
  for (let i = 0; i < timedSamples.length; ++i) {
    const entry = timedSamples[i]!;
    if (entry.observation.threads_truncated) threadsTruncated = true;
    const isLast = i === lastSampleIndex;
    for (const thread of entry.observation.threads) {
      const key = `${String(thread.tid)}@${thread.creation_time === null ? "unknown" : String(thread.creation_time)}`;
      if (!seenThreadKeys.has(key)) {
        seenThreadKeys.add(key);
        observedThreadKeys += 1;
      }
      const existing = trackedThreads.get(key);
      if (existing === undefined) {
        if (trackedThreads.size >= maxTrackedThreads) {
          threadsTruncated = true;
          continue;
        }
        trackedThreads.set(key, {
          tid: thread.tid,
          name: thread.name,
          firstSeenMs: round3(entry.elapsedMs),
          lastSeenMs: round3(entry.elapsedMs),
          firstKernelMs: thread.kernel_time_ms,
          firstUserMs: thread.user_time_ms,
          lastKernelMs: thread.kernel_time_ms,
          lastUserMs: thread.user_time_ms,
          aliveAtEnd: isLast,
        });
      } else {
        existing.lastSeenMs = round3(entry.elapsedMs);
        if (thread.name !== null) existing.name = thread.name;
        if (thread.kernel_time_ms !== null)
          existing.lastKernelMs = thread.kernel_time_ms;
        if (thread.user_time_ms !== null)
          existing.lastUserMs = thread.user_time_ms;
        if (isLast) existing.aliveAtEnd = true;
      }
    }
  }
  if (threadsTruncated) {
    truncated = true;
    addGap(
      `Retained thread summary reached max_threads (${String(input.max_threads)}); raise max_threads to track more distinct threads`,
    );
  }
  const threadItems = [...trackedThreads.values()]
    .map((tracker) => {
      const { firstKernelMs, lastKernelMs, firstUserMs, lastUserMs } = tracker;
      const kDelta =
        firstKernelMs !== null && lastKernelMs !== null
          ? round3(Math.max(0, lastKernelMs - firstKernelMs))
          : null;
      const uDelta =
        firstUserMs !== null && lastUserMs !== null
          ? round3(Math.max(0, lastUserMs - firstUserMs))
          : null;
      const totalDelta =
        kDelta !== null && uDelta !== null ? round3(kDelta + uDelta) : null;
      const endTotal =
        lastKernelMs !== null && lastUserMs !== null
          ? round3(lastKernelMs + lastUserMs)
          : null;
      const cpuPct =
        totalDelta !== null && elapsedMs > 0
          ? round3((totalDelta / elapsedMs) * 100)
          : null;
      return {
        tid: tracker.tid,
        name: tracker.name,
        first_seen_ms: tracker.firstSeenMs,
        last_seen_ms: tracker.lastSeenMs,
        alive_at_end: tracker.aliveAtEnd,
        kernel_delta_ms: kDelta,
        user_delta_ms: uDelta,
        total_cpu_delta_ms: totalDelta,
        total_cpu_end_ms: endTotal,
        cpu_percent: cpuPct,
      };
    })
    .sort((left, right) => {
      const lDelta = left.total_cpu_delta_ms ?? -1;
      const rDelta = right.total_cpu_delta_ms ?? -1;
      if (rDelta !== lDelta) return rDelta - lDelta;
      const lEnd = left.total_cpu_end_ms ?? -1;
      const rEnd = right.total_cpu_end_ms ?? -1;
      if (rEnd !== lEnd) return rEnd - lEnd;
      return left.tid - right.tid;
    });

  const endModSource: WindowsProcessModuleObservation =
    finalModuleObservation ?? {
      available: last.observation.modules_available,
      total: last.observation.total_modules,
      truncated: last.observation.modules_truncated,
      modules: last.observation.modules,
      windows_directory: last.observation.windows_directory,
    };
  const winDir =
    endModSource.windows_directory ??
    last.observation.windows_directory ??
    first.observation.windows_directory;
  const classifyList = (raw: readonly WindowsProcessObservedModule[]) =>
    sortModules(
      raw.map((mod) => ({
        path: mod.path,
        base_address: mod.base_address,
        size_bytes: mod.size_bytes,
        classification: classifyWindowsModule(
          mod.path,
          first.observation.executable,
          winDir,
        ),
      })),
    );
  const startModules = first.observation.modules_available
    ? classifyList(first.observation.modules)
    : [];
  const endModules = endModSource.available
    ? classifyList(endModSource.modules)
    : startModules;
  const modulesAvailable =
    first.observation.modules_available || endModSource.available;
  const modulesTruncated =
    first.observation.modules_truncated || endModSource.truncated;
  const hasSeparateEndpoints =
    timedSamples.length > 1 || finalModuleObservation !== undefined;
  const startHasUnknownPath = startModules.some((mod) => mod.path === null);
  const endHasUnknownPath = endModules.some((mod) => mod.path === null);
  const startKeys = new Set(
    startModules
      .map(moduleIdentityKey)
      .filter((key): key is string => key !== null),
  );
  const endKeys = new Set(
    endModules
      .map(moduleIdentityKey)
      .filter((key): key is string => key !== null),
  );
  const canDiffModules =
    first.observation.modules_available &&
    endModSource.available &&
    hasSeparateEndpoints;
  const canComputeLoaded =
    canDiffModules &&
    !first.observation.modules_truncated &&
    !startHasUnknownPath;
  const canComputeUnloaded =
    canDiffModules && !endModSource.truncated && !endHasUnknownPath;
  if (canDiffModules && !canComputeLoaded) {
    truncated = true;
    addGap(
      "loaded_during_sampling omitted because initial module inventory was truncated or had unreadable paths",
    );
  }
  if (canDiffModules && !canComputeUnloaded) {
    truncated = true;
    addGap(
      "unloaded_during_sampling omitted because final module inventory was truncated or had unreadable paths",
    );
  }
  const loadedDuringSampling = canComputeLoaded
    ? endModules.filter((mod) => {
        const key = moduleIdentityKey(mod);
        return key !== null && !startKeys.has(key);
      })
    : [];
  const unloadedDuringSampling = canComputeUnloaded
    ? startModules.filter((mod) => {
        const key = moduleIdentityKey(mod);
        return key !== null && !endKeys.has(key);
      })
    : [];
  const thirdPartyCount = endModules.filter(
    (mod) => mod.classification === "third-party",
  ).length;

  const samples = timedSamples.map((entry, index) => ({
    index,
    elapsed_ms: round3(entry.elapsedMs),
    memory: entry.observation.memory,
    cpu: entry.observation.cpu,
    handle_count: entry.observation.handle_count,
    gdi_object_count: entry.observation.gdi_object_count,
    user_object_count: entry.observation.user_object_count,
    thread_count: entry.observation.total_threads,
  }));

  const coverageAccumulator = new CoverageAccumulator().recordComplete();
  if (truncated)
    coverageAccumulator.recordOmission("sampling reached a configured bound");
  for (const gap of gaps) coverageAccumulator.recordOmission(gap);
  const coverage = coverageAccumulator.finalizeKnown();
  const outputLimit = windowsProcessSampleOutputLimit(input);
  const outputSource =
    input.producer_limits?.output_bytes === undefined
      ? "default"
      : "caller-selected";
  const limitations = [
    "Read-only observation of one explicitly selected already-running Windows process bound to the active PE executable target; REA starts no target process, injects no DLL or code, and requests no elevation.",
    "Initial target binding verifies exact PID, process creation time, live MEM_IMAGE backing file identity (NT object path, volume/file ID, PE header metadata), and SHA-256; subsequent samples re-verify PID liveness, creation time, and mapped backing path. Native probes run inside a Job-Object-owned worker process so cancellation stops even stalled file reads.",
    "Per-thread CPU deltas attribute time only across intervals where a thread was observed in both snapshots (keyed by TID and creation time). Short-lived threads that start and exit between intervals are not captured.",
    "Module classification marks paths under Windows (%SystemRoot%) as system, paths under the target executable directory as target-directory, and other loaded modules as third-party; module deltas compare the first and last snapshots.",
    `Sampling is bounded by caller-selected duration_ms (${String(input.duration_ms)} ms), interval_ms (${String(input.interval_ms)} ms), max_samples (${String(input.max_samples)}), max_threads (${String(input.max_threads)}), max_modules (${String(input.max_modules)}), and ${outputLimit.parameter} (${String(outputLimit.effective_value)} weighted bytes, ${outputSource}).`,
  ];

  return windowsProcessSamplingResultSchema.parse({
    target_sha256: targetSha256,
    process: {
      pid: first.observation.pid,
      executable: first.observation.executable,
      launch_time: first.observation.launch_time,
      exited_during_sampling: observedExit,
    },
    sampling: {
      requested_duration_ms: input.duration_ms,
      interval_ms: input.interval_ms,
      elapsed_ms: elapsedMs,
      sample_count: timedSamples.length,
      max_samples: input.max_samples,
      max_threads: input.max_threads,
      max_modules: input.max_modules,
    },
    memory_summary: {
      initial_private_bytes: privateStats.initial,
      peak_private_bytes: privateStats.peak,
      final_private_bytes: privateStats.final,
      private_delta_bytes: privateStats.delta,
      private_receded_from_peak_bytes: privateStats.recededFromPeak,
      initial_working_set_bytes: wsStats.initial,
      peak_working_set_bytes: wsStats.peak,
      final_working_set_bytes: wsStats.final,
      working_set_delta_bytes: wsStats.delta,
      working_set_receded_from_peak_bytes: wsStats.recededFromPeak,
      peak_reported_working_set_bytes: peakReportedWs,
    },
    cpu_summary: {
      kernel_delta_ms: kernelDeltaMs,
      user_delta_ms: userDeltaMs,
      total_cpu_delta_ms: totalCpuDeltaMs,
      average_cpu_percent: averageCpuPercent,
    },
    resource_summary: {
      initial_handles: handleStats.initial,
      peak_handles: handleStats.peak,
      final_handles: handleStats.final,
      handles_delta: handleStats.delta,
      initial_gdi_objects: gdiStats.initial,
      peak_gdi_objects: gdiStats.peak,
      final_gdi_objects: gdiStats.final,
      gdi_objects_delta: gdiStats.delta,
      initial_user_objects: userStats.initial,
      peak_user_objects: userStats.peak,
      final_user_objects: userStats.final,
      user_objects_delta: userStats.delta,
      initial_threads: threadStats.initial,
      peak_threads: threadStats.peak,
      final_threads: threadStats.final,
      threads_delta: threadStats.delta,
      threads_receded_from_peak: threadStats.recededFromPeak,
    },
    threads: {
      enabled: input.include_threads,
      total_observed: input.include_threads
        ? Math.max(observedThreadKeys, threadStats.peak ?? 0)
        : null,
      retained: threadItems.length,
      truncated: threadsTruncated,
      items: threadItems,
    },
    modules: {
      enabled: input.include_modules,
      available: modulesAvailable,
      initial_total: first.observation.total_modules,
      final_total: endModSource.total,
      retained: endModules.length,
      truncated: modulesTruncated,
      third_party_count: thirdPartyCount,
      items: endModules,
      loaded_during_sampling: loadedDuringSampling,
      unloaded_during_sampling: unloadedDuringSampling,
    },
    samples,
    coverage,
    truncated,
    gaps,
    limitations,
  });
};
