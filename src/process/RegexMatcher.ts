import { addAbortListener } from "node:events";
import { readRuntimeSetting } from "../config/runtimeAnalysisSettings.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { isRecord } from "../kernel/isRecord.js";
import { errorMessage } from "../kernel/errorMessage.js";

import type {
  AnalysisError,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  DEFAULT_REGEX_MATCHING_DEADLINE,
  REGEX_MATCHING_DEADLINE_SETTING,
  regexMatchingDeadlineContinuingRecovery,
  regexMatchingDeadlineRecovery,
  type RegexMatchingDeadline,
} from "../config/regexMatchingDeadline.js";
import {
  DEFAULT_REGEX_WORKER_HEAP_REQUEST,
  REGEX_WORKER_HEAP_REQUEST_SETTING,
  regexWorkerHeapRequestContinuingRecovery,
  regexWorkerHeapRequestRecovery,
  type RegexWorkerHeapRequest,
} from "../config/regexWorkerHeapRequest.js";
import { decodeStrictUtf8, strictUtf8Decoder } from "../domain/strictUtf8.js";
const OLD_SPACE_FLAG = /^--max[-_]old[-_]space[-_]size(?:=(.*))?$/u;
const OLD_SPACE_PERCENT_FLAG =
  /^--max[-_]old[-_]space[-_]size[-_]percentage(?:=.*)?$/u;
const MAX_HEAP_FLAG = /^--max[-_]heap[-_]size(?:=(.*))?$/u;
const ENV_FILE_FLAG = /^--env-file(?:-if-exists)?(?:=.*)?$/u;
const CONFIG_FILE_FLAG = /^--experimental-(?:default-)?config-file(?:=.*)?$/u;

export type RegexWorkerHeapLimit =
  | {
      readonly kind: "effective";
      readonly mib: number;
      readonly overridden: boolean;
    }
  | { readonly kind: "unknown" };

const nodeOptionsArgv = (
  nodeOptions: string,
): readonly string[] | undefined => {
  const argv: string[] = [];
  let inString = false;
  let startNew = true;
  for (let index = 0; index < nodeOptions.length; index += 1) {
    let character = nodeOptions.charAt(index);
    if (character === "\\" && inString) {
      if (index + 1 >= nodeOptions.length) return undefined;
      index += 1;
      character = nodeOptions.charAt(index);
    } else if (character === " " && !inString) {
      startNew = true;
      continue;
    } else if (character === '"') {
      inString = !inString;
      continue;
    }
    if (startNew) {
      argv.push(character);
      startNew = false;
    } else {
      const last = argv.length - 1;
      argv[last] = `${argv[last] ?? ""}${character}`;
    }
  }
  return inString ? undefined : argv;
};

const parsedFlagMiB = (
  token: string,
  flag: RegExp,
): number | "absent" | "unrecognized" => {
  const match = flag.exec(token);
  if (match === null) return "absent";
  const raw = match[1];
  if (raw === undefined) return "unrecognized";
  if (raw === "") return 0;
  if (!/^\+?\d+$/u.test(raw)) return "unrecognized";
  const mib = Number(raw);
  return Number.isSafeInteger(mib) ? mib : "unrecognized";
};

export const resolveRegexWorkerHeap = (
  execArgv: readonly string[],
  nodeOptions: string | undefined,
  request: RegexWorkerHeapRequest = DEFAULT_REGEX_WORKER_HEAP_REQUEST,
): RegexWorkerHeapLimit => {
  const requestedHeap = {
    kind: "effective" as const,
    mib: request.heapMiB,
    overridden: false as const,
  };
  const fromEnvironment =
    nodeOptions === undefined ? [] : nodeOptionsArgv(nodeOptions);
  const tokens = [...(fromEnvironment ?? []), ...execArgv];
  if (
    tokens.some((token) => CONFIG_FILE_FLAG.test(token)) ||
    (nodeOptions === undefined &&
      tokens.some((token) => ENV_FILE_FLAG.test(token)))
  )
    return { kind: "unknown" };
  let limit: RegexWorkerHeapLimit =
    fromEnvironment === undefined ? { kind: "unknown" } : requestedHeap;
  let percentage = false;
  let maxHeap: "clear" | "positive" | "unrecognized" = "clear";
  for (const token of tokens) {
    if (OLD_SPACE_PERCENT_FLAG.test(token)) {
      percentage = true;
      limit = { kind: "unknown" };
      continue;
    }
    if (percentage) continue;
    const totalHeap = parsedFlagMiB(token, MAX_HEAP_FLAG);
    if (totalHeap === "unrecognized") {
      maxHeap = "unrecognized";
      continue;
    }
    if (totalHeap !== "absent") {
      if (maxHeap !== "unrecognized")
        maxHeap = totalHeap > 0 ? "positive" : "clear";
      continue;
    }
    const parsed = parsedFlagMiB(token, OLD_SPACE_FLAG);
    if (parsed === "absent") continue;
    if (parsed === "unrecognized") {
      limit = { kind: "unknown" };
      continue;
    }
    limit =
      parsed > 0
        ? { kind: "effective", mib: parsed, overridden: true }
        : requestedHeap;
  }
  return maxHeap === "clear" ? limit : { kind: "unknown" };
};

export type LaunchNodeOptions =
  | { readonly kind: "recovered"; readonly value: string | undefined }
  | { readonly kind: "unrecoverable" };

const nodeOptionsKey = Buffer.from("NODE_OPTIONS=");

const nodeOptionsFromEnviron = (
  raw: Buffer,
): string | undefined | "invalid" => {
  let offset = 0;
  while (offset < raw.length) {
    const end = raw.indexOf(0, offset);
    const entryEnd = end === -1 ? raw.length : end;
    const entry = raw.subarray(offset, entryEnd);
    if (
      entry.length >= nodeOptionsKey.length &&
      entry.subarray(0, nodeOptionsKey.length).equals(nodeOptionsKey)
    ) {
      try {
        return decodeStrictUtf8(
          entry.subarray(nodeOptionsKey.length),
          "strip-signature",
        );
      } catch {
        return "invalid";
      }
    }
    if (end === -1) break;
    offset = end + 1;
  }
  return undefined;
};

export const readLaunchNodeOptions = (
  platform: NodeJS.Platform,
): LaunchNodeOptions => {
  if (platform !== "linux") return { kind: "unrecoverable" };
  let raw: Buffer;
  try {
    raw = readFileSync("/proc/self/environ");
  } catch {
    return { kind: "unrecoverable" };
  }
  const value = nodeOptionsFromEnviron(raw);
  return value === "invalid"
    ? { kind: "unrecoverable" }
    : { kind: "recovered", value };
};

const VALUE_OPTION_NAMES =
  "--allow-fs-read,--allow-fs-write,--build-sea,--build-snapshot-config,--conditions,--cpu-prof-dir,--cpu-prof-interval,--cpu-prof-name,--debug-port,--diagnostic-dir,--disable-proto,--disable-warning,--dns-result-order,--env-file,--env-file-if-exists,--eval,--experimental-config-file,--experimental-default-type,--experimental-loader,--experimental-sea-config,--experimental-test-isolation,--heap-prof-dir,--heap-prof-interval,--heap-prof-name,--heapsnapshot-near-heap-limit,--heapsnapshot-signal,--icu-data-dir,--import,--input-type,--inspect-port,--inspect-publish-uid,--loader,--localstorage-file,--max-http-header-size,--max-old-space-size-percentage,--network-family-autoselection-attempt-timeout,--openssl-config,--print,--redirect-warnings,--report-dir,--report-directory,--report-filename,--report-signal,--require,--run,--secure-heap,--secure-heap-min,--snapshot-blob,--test-concurrency,--test-coverage-branches,--test-coverage-exclude,--test-coverage-functions,--test-coverage-include,--test-coverage-lines,--test-global-setup,--test-isolation,--test-name-pattern,--test-reporter,--test-reporter-destination,--test-shard,--test-skip-pattern,--test-timeout,--title,--tls-cipher-list,--tls-keylog,--trace-event-categories,--trace-event-file-pattern,--trace-require-module,--unhandled-rejections,--use-largepages,--v8-pool-size,--watch-kill-signal,--watch-path,-C,-e,-p,-pe,-r";
const FLAG_OPTION_NAMES =
  "--abort-on-uncaught-exception,--allow-addons,--allow-child-process,--allow-inspector,--allow-net,--allow-wasi,--allow-worker,--build-snapshot,--check,--completion-bash,--cpu-prof,--disable-sigusr1,--disable-wasm-trap-handler,--disallow-code-generation-from-strings,--enable-etw-stack-walking,--enable-fips,--enable-network-family-autoselection,--enable-source-maps,--entry-url,--experimental-addon-modules,--experimental-async-context-frame,--experimental-default-config-file,--experimental-eventsource,--experimental-import-meta-resolve,--experimental-inspector-network-resource,--experimental-network-inspection,--experimental-permission,--experimental-print-required-tla,--experimental-quic,--experimental-storage-inspection,--experimental-stream-iter,--experimental-test-coverage,--experimental-test-module-mocks,--experimental-transform-types,--experimental-vm-modules,--experimental-webstorage,--experimental-worker-inspection,--expose-gc,--force-context-aware,--force-fips,--force-node-api-uncaught-exceptions-policy,--frozen-intrinsics,--heap-prof,--heap-snapshot-on-oom,--help,--huge-max-old-generation-size,--insecure-http-parser,--inspect,--inspect-brk,--inspect-wait,--interactive,--interpreted-frames-native-stack,--jitless,--max-heap-size,--max-old-space-size,--max-semi-space-size,--no-addons,--no-async-context-frame,--no-deprecation,--no-experimental-detect-module,--no-experimental-fetch,--no-experimental-global-customevent,--no-experimental-global-navigator,--no-experimental-global-webcrypto,--no-experimental-repl-await,--no-experimental-require-module,--no-experimental-sqlite,--no-experimental-strip-types,--no-experimental-websocket,--no-experimental-webstorage,--no-extra-info-on-fatal-exception,--no-force-async-hooks-checks,--no-global-search-paths,--no-network-family-autoselection,--no-require-module,--no-strip-types,--no-warnings,--node-memory-debug,--openssl-legacy-provider,--openssl-shared-config,--pending-deprecation,--permission,--permission-audit,--preserve-symlinks,--preserve-symlinks-main,--prof,--prof-process,--report-compact,--report-exclude-env,--report-exclude-network,--report-on-fatalerror,--report-on-signal,--report-uncaught-exception,--test,--test-force-exit,--test-only,--test-rerun-failures,--test-update-snapshots,--throw-deprecation,--tls-max-v1.2,--tls-max-v1.3,--tls-min-v1.0,--tls-min-v1.1,--tls-min-v1.2,--tls-min-v1.3,--trace-atomics-wait,--trace-deprecation,--trace-env,--trace-env-js-stack,--trace-env-native-stack,--trace-exit,--trace-promises,--trace-sigint,--trace-sync-io,--trace-tls,--trace-uncaught,--trace-warnings,--track-heap-objects,--use-bundled-ca,--use-env-proxy,--use-openssl-ca,--use-system-ca,--v8-options,--version,--watch,--watch-preserve-output,--zero-fill-buffers,-c,-h,-i,-v";
const VALUE_OPTIONS = new Set(VALUE_OPTION_NAMES.split(","));
const FLAG_OPTIONS = new Set(FLAG_OPTION_NAMES.split(","));

export type LaunchExecArgv =
  | { readonly kind: "recovered"; readonly value: readonly string[] }
  | { readonly kind: "unrecoverable" };

const commandLineTokens = (raw: Buffer): readonly string[] | "invalid" => {
  if (raw.length === 0) return "invalid";
  const end = raw[raw.length - 1] === 0 ? raw.length - 1 : raw.length;
  const tokens: string[] = [];
  const decoder = strictUtf8Decoder("strip-signature");
  let offset = 0;
  while (offset < end) {
    const next = raw.indexOf(0, offset);
    const tokenEnd = next === -1 || next > end ? end : next;
    try {
      tokens.push(decoder.decode(raw.subarray(offset, tokenEnd)));
    } catch {
      return "invalid";
    }
    if (next === -1 || next >= end) break;
    offset = next + 1;
  }
  return tokens.length === 0 ? "invalid" : tokens;
};

const normalizedOption = (
  token: string,
): { readonly name: string; readonly inline: boolean } => {
  if (!token.startsWith("--")) return { name: token, inline: false };
  const equals = token.indexOf("=");
  const rawName = equals === -1 ? token : token.slice(0, equals);
  return {
    name: `${rawName.slice(0, 2)}${rawName.slice(2).replaceAll("_", "-")}`,
    inline: equals !== -1,
  };
};

const ENTRY_OPTIONS = new Set(["-e", "--eval", "-p", "--print", "-pe"]);

export const execArgvFromCommandLine = (raw: Buffer): LaunchExecArgv => {
  const tokens = commandLineTokens(raw);
  if (tokens === "invalid" || tokens.length === 0 || tokens[0] === "")
    return { kind: "unrecoverable" };
  const exec: string[] = [];
  let sawEntry = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.length === 0) return { kind: "unrecoverable" };
    if (token === "--") {
      const entry = tokens[index + 1];
      if (entry === undefined || entry.length === 0)
        return { kind: "unrecoverable" };
      sawEntry = true;
      break;
    }
    if (token === "-" || !token.startsWith("-")) {
      sawEntry = true;
      break;
    }
    exec.push(token);
    const option = normalizedOption(token);
    const entryOption = ENTRY_OPTIONS.has(option.name);
    if (option.inline) {
      if (entryOption) sawEntry = true;
      continue;
    }
    if (VALUE_OPTIONS.has(option.name)) {
      const value = tokens[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("-"))
        return { kind: "unrecoverable" };
      exec.push(value);
      index += 1;
      if (entryOption) sawEntry = true;
      continue;
    }
    if (FLAG_OPTIONS.has(option.name)) continue;
    const next = tokens[index + 1];
    if (next !== undefined && (next.length === 0 || !next.startsWith("-")))
      return { kind: "unrecoverable" };
  }
  if (!sawEntry) return { kind: "unrecoverable" };
  return { kind: "recovered", value: exec };
};

export const readLaunchExecArgv = (
  platform: NodeJS.Platform,
): LaunchExecArgv => {
  if (platform !== "linux") return { kind: "unrecoverable" };
  let raw: Buffer;
  try {
    raw = readFileSync("/proc/self/cmdline");
  } catch {
    return { kind: "unrecoverable" };
  }
  return execArgvFromCommandLine(raw);
};

export const resolveLaunchRegexWorkerHeap = (
  launchExecArgv: LaunchExecArgv,
  launchNodeOptions: LaunchNodeOptions,
  request: RegexWorkerHeapRequest = DEFAULT_REGEX_WORKER_HEAP_REQUEST,
): RegexWorkerHeapLimit =>
  launchExecArgv.kind === "unrecoverable" ||
  launchNodeOptions.kind === "unrecoverable"
    ? { kind: "unknown" }
    : resolveRegexWorkerHeap(
        launchExecArgv.value,
        launchNodeOptions.value,
        request,
      );

const launchRegexWorkerHeap = resolveLaunchRegexWorkerHeap(
  readLaunchExecArgv(HOST_PLATFORM.platform),
  readLaunchNodeOptions(HOST_PLATFORM.platform),
);

const heapForWorkerRequest = (
  request: RegexWorkerHeapRequest,
): RegexWorkerHeapLimit =>
  launchRegexWorkerHeap.kind === "effective" &&
  !launchRegexWorkerHeap.overridden
    ? { ...launchRegexWorkerHeap, mib: request.heapMiB }
    : launchRegexWorkerHeap;

const heapBound = (
  heap: RegexWorkerHeapLimit,
  request: RegexWorkerHeapRequest,
  recovery = regexWorkerHeapRequestRecovery(request),
): string => {
  if (heap.kind === "unknown")
    return `The worker requests ${String(request.heapMiB)} MiB. The effective old-generation heap was not established from the launch flags. --max-old-space-size, --max-old-space-size-percentage, --max-heap-size, --env-file, --env-file-if-exists, --experimental-config-file, and --experimental-default-config-file can change that request. ${recovery}`;
  const override = `A positive Node --max-old-space-size, including NODE_OPTIONS, overrides the ${String(request.heapMiB)} MiB worker request`;
  return heap.overridden
    ? `${override} and sets this process's effective heap to ${String(heap.mib)} MiB. ${recovery}`
    : `${override}. This process has no positive override, so the effective heap is ${String(heap.mib)} MiB. ${recovery}`;
};

export const regexMatchingLimitation = (
  heap: RegexWorkerHeapLimit,
  deadline: RegexMatchingDeadline = DEFAULT_REGEX_MATCHING_DEADLINE,
  request: RegexWorkerHeapRequest = DEFAULT_REGEX_WORKER_HEAP_REQUEST,
): string => {
  const requested = `${String(request.heapMiB)} MiB worker heap request (source ${request.source})`;
  const heapText =
    heap.kind === "unknown"
      ? `a ${requested}; launch heap flags can change the effective old-generation heap, which was not established`
      : heap.overridden
        ? `an effective ${String(heap.mib)} MiB old-generation heap set by a positive Node --max-old-space-size over its ${requested}`
        : `an effective ${String(heap.mib)} MiB old-generation heap from its ${requested}`;
  return `Regex mode uses ECMAScript Unicode semantics in a cancellable worker with a ${String(deadline.deadlineMs)} ms matching deadline (source ${deadline.source}) and ${heapText}. inspect_analysis_settings and update_analysis_settings read and change regex.matching_deadline_ms and regex.worker_heap_request_mib; ${REGEX_MATCHING_DEADLINE_SETTING} and ${REGEX_WORKER_HEAP_REQUEST_SETTING} seed them at launch. Deadline and heap errors report the bounds and recovery. Matching failure leaves the service available.`;
};

export const launchRegexMatchingLimitation = (
  deadline: RegexMatchingDeadline = DEFAULT_REGEX_MATCHING_DEADLINE,
  request: RegexWorkerHeapRequest = DEFAULT_REGEX_WORKER_HEAP_REQUEST,
): string => {
  const limitation = readRuntimeSetting(() =>
    regexMatchingLimitation(heapForWorkerRequest(request), deadline, request),
  );
  return limitation.ok
    ? limitation.value
    : "Regex mode is unavailable until its invalid launch configuration is corrected with update_analysis_settings or by restarting REA. Inspect analysis settings for the affected value.";
};

export const REGEX_MATCHING_LIMITATION = launchRegexMatchingLimitation();

export const regexMatchingDeadlineError = (
  operation: string,
  deadline: RegexMatchingDeadline = DEFAULT_REGEX_MATCHING_DEADLINE,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    "cpu",
    `Regex matching exceeded its supervised deadline of ${String(deadline.deadlineMs)} ms (source ${deadline.source}). ${regexMatchingDeadlineRecovery(deadline)} Simplify the ECMAScript Unicode regex or use literal mode.`,
    {
      matching_deadline_ms: deadline.deadlineMs,
      matching_deadline_source: deadline.source,
    },
    {
      limit: analysisSettingLimit(
        "regex.matching_deadline_ms",
        deadline.deadlineMs,
        deadline.source,
      ),
      continuingCallerGuidance: {
        userMessage: "The service remains available.",
        remediationAction: `${regexMatchingDeadlineContinuingRecovery(deadline)} Simplify the ECMAScript Unicode regex or use literal mode, then retry in the same session.`,
      },
    },
  );

export const regexWorkerHeapError = (
  operation: string,
  cause: Error,
  heap: RegexWorkerHeapLimit = launchRegexWorkerHeap,
  request: RegexWorkerHeapRequest = DEFAULT_REGEX_WORKER_HEAP_REQUEST,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    "memory",
    heap.kind === "effective"
      ? `Regex worker exhausted its effective ${String(heap.mib)} MiB old-generation heap.`
      : "Regex worker exhausted its old-generation heap. The effective heap was not established.",
    heap.kind === "effective"
      ? {
          worker_heap_mib: heap.mib,
          requested_worker_heap_mib: request.heapMiB,
          requested_worker_heap_source: request.source,
        }
      : {
          requested_worker_heap_mib: request.heapMiB,
          requested_worker_heap_source: request.source,
        },
    {
      cause,
      ...(heap.kind === "effective" && !heap.overridden
        ? {
            limit: analysisSettingLimit(
              "regex.worker_heap_request_mib",
              request.heapMiB,
              request.source,
            ),
          }
        : {
            remediationAction: `${heapBound(heap, request)} Set ${REGEX_WORKER_HEAP_REQUEST_SETTING} in the environment that starts the next REA invocation. Restart REA after changing --max-old-space-size. A launch --max-old-space-size-percentage takes precedence over that flag in either order. Simplify the pattern or use literal mode.`,
          }),
      continuingCallerGuidance: {
        remediationAction: `${heapBound(heap, request, regexWorkerHeapRequestContinuingRecovery(request))} Call update_analysis_settings with setting regex.worker_heap_request_mib to change the request for the next worker in this session. Launch heap flags can still override it. The launch seed remains ${REGEX_WORKER_HEAP_REQUEST_SETTING}. A launch --max-old-space-size-percentage takes precedence over --max-old-space-size in either order. Simplify the pattern or use literal mode.`,
      },
    },
  );
export const invalidRegexPatternError = (
  operation: string,
  reason: string,
  options: AnalysisErrorOptions & {
    readonly userMessage?: string;
    readonly path?: readonly (string | number)[];
  } = {},
): AnalysisInputError => {
  const { path = ["pattern"], ...errorOptions } = options;
  return new AnalysisInputError(
    operation,
    {
      ...errorOptions,
      userMessage:
        errorOptions.userMessage ?? `Invalid regex pattern: ${reason}`,
      remediationAction:
        "Correct the pattern using the reported regex syntax error, or select mode literal to search for the text literally, then retry.",
    },
    [{ path, reason: "invalid_format", message: reason }],
  );
};

type WorkerReply =
  | { readonly kind: "matched"; readonly indices: readonly number[] }
  | { readonly kind: "invalid_pattern"; readonly reason: string }
  | { readonly kind: "malformed" }
  | { readonly kind: "invalid_indices" };

const parseWorkerReply = (
  message: unknown,
  valueCount: number,
): WorkerReply => {
  if (!isRecord(message) || Object.keys(message).length !== 2)
    return { kind: "malformed" };
  if (message.status === "invalid_pattern") {
    if (!Object.hasOwn(message, "reason") || typeof message.reason !== "string")
      return { kind: "malformed" };
    return { kind: "invalid_pattern", reason: message.reason };
  }
  if (
    message.status !== "matched" ||
    !Object.hasOwn(message, "indices") ||
    !Array.isArray(message.indices)
  )
    return { kind: "malformed" };
  const indices: unknown[] = message.indices;
  let previous = -1;
  let outOfOrderOrRange = false;
  for (let position = 0; position < indices.length; position += 1) {
    const index = indices[position];
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
      return { kind: "malformed" };
    if (index >= valueCount || index <= previous) outOfOrderOrRange = true;
    previous = index;
  }
  if (outOfOrderOrRange) return { kind: "invalid_indices" };
  return { kind: "matched", indices: indices as number[] };
};

const REGEX_PACK_CHUNK_ITEMS = 4096;
const REGEX_PACK_CHUNK_CHARS = 262_144;

interface PackedRegexChunk {
  readonly buffer: ArrayBuffer;
  readonly encoding: "latin1" | "utf16le";
  readonly startIndex: number;
  readonly count: number;
}

interface PackedRegexValues {
  readonly lengthsBuffer: ArrayBuffer;
  readonly chunks: readonly PackedRegexChunk[];
}

interface PackedRegexTransfer {
  readonly packed: PackedRegexValues;
  readonly transferList: ArrayBuffer[];
}

const packRegexValues = (values: readonly string[]): PackedRegexTransfer => {
  const count = values.length;
  const lengths = new Uint32Array(count);
  const chunks: PackedRegexChunk[] = [];
  const transferList: ArrayBuffer[] = [lengths.buffer];
  let index = 0;
  while (index < count) {
    const startIndex = index;
    const parts: string[] = [];
    let chars = 0;
    const itemLimit = Math.min(count, startIndex + REGEX_PACK_CHUNK_ITEMS);
    while (index < itemLimit) {
      const value = values[index]!;
      const len = value.length;
      if (parts.length > 0 && chars + len > REGEX_PACK_CHUNK_CHARS) break;
      lengths[index] = len;
      parts.push(value);
      chars += len;
      index += 1;
    }
    const joined = parts.join("");
    const isAscii = Buffer.byteLength(joined, "utf8") === joined.length;
    const encoding: "latin1" | "utf16le" = isAscii ? "latin1" : "utf16le";
    const byteLength = isAscii ? joined.length : joined.length * 2;
    const buffer = new ArrayBuffer(byteLength);
    if (byteLength > 0) {
      Buffer.from(buffer).write(joined, encoding);
    }
    chunks.push({
      buffer,
      encoding,
      startIndex,
      count: index - startIndex,
    });
    transferList.push(buffer);
  }
  return {
    packed: {
      lengthsBuffer: lengths.buffer,
      chunks,
    },
    transferList,
  };
};

const WORKER_SOURCE = String.raw`
const { parentPort } = process.getBuiltinModule("node:worker_threads");
parentPort.on("message", (job) => {
  let expression;
  try {
    expression = new RegExp(job.pattern, job.caseSensitive ? "u" : "iu");
  } catch (cause) {
    parentPort.postMessage({ status: "invalid_pattern", reason: cause instanceof Error ? cause.message : String(cause) });
    return;
  }
  const indices = [];
  const { lengthsBuffer, chunks } = job.packed;
  const lengths = new Uint32Array(lengthsBuffer);
  for (let c = 0; c < chunks.length; c += 1) {
    const chunk = chunks[c];
    const block = Buffer.from(chunk.buffer).toString(chunk.encoding);
    let offset = 0;
    for (let index = chunk.startIndex, end = index + chunk.count; index < end; index += 1) {
      const len = lengths[index];
      if (expression.test(block.slice(offset, offset + len)))
        indices.push(index);
      offset += len;
    }
  }
  parentPort.postMessage({ status: "matched", indices });
});
`;

const MAX_POOLED_REGEX_WORKERS = 4;
const REGEX_WORKER_IDLE_MS = 10_000;
const REGEX_WORKER_RESOURCE = "regex-worker";

interface PooledRegexWorker {
  readonly worker: Worker;
  readonly heapMiB: number;
  busy: boolean;
  exited: boolean;
  stopping: boolean;
  stopFailure?: unknown;
  idleTimer?: NodeJS.Timeout | undefined;
  stopPromise?: Promise<void> | undefined;
  resolveStop?: (() => void) | undefined;
  rejectStop?: ((cause: unknown) => void) | undefined;
  onMessage?: ((message: unknown) => void) | undefined;
  onError?: ((cause: Error & { code?: string }) => void) | undefined;
  onExit?: ((code: number) => void) | undefined;
}

interface RegexWorkerWaiter {
  readonly heapMiB: number;
  readonly grant: (entry: PooledRegexWorker) => void;
  readonly fail: (cause: unknown) => void;
}

const regexWorkerPool: PooledRegexWorker[] = [];
const regexWorkerWaiters: RegexWorkerWaiter[] = [];

const isIdleRegexWorker = (entry: PooledRegexWorker): boolean =>
  !entry.busy && !entry.stopping && entry.stopFailure === undefined;

const clearRegexWorkerHandlers = (entry: PooledRegexWorker): void => {
  entry.onMessage = undefined;
  entry.onError = undefined;
  entry.onExit = undefined;
};

const regexWorkerStopFailure = (
  operation: string,
  entry: PooledRegexWorker,
  cause: unknown,
): AnalysisOutputError =>
  new AnalysisOutputError(
    operation,
    "Regex worker did not stop after its match ended",
    {
      cause,
      diagnostics: { worker_heap_mib: entry.heapMiB },
      cleanup: {
        reason: "Regex worker termination failed",
        resources: [REGEX_WORKER_RESOURCE],
      },
    },
  );

const forgetRegexWorkerStop = (entry: PooledRegexWorker): void => {
  entry.resolveStop = undefined;
  entry.rejectStop = undefined;
};

const settleRegexWorkerExit = (entry: PooledRegexWorker): void => {
  if (entry.exited) return;
  entry.exited = true;
  entry.stopping = false;
  entry.busy = false;
  entry.stopFailure = undefined;
  if (entry.idleTimer !== undefined) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  const index = regexWorkerPool.indexOf(entry);
  if (index !== -1) regexWorkerPool.splice(index, 1);
  const resolve = entry.resolveStop;
  forgetRegexWorkerStop(entry);
  resolve?.();
  serveRegexWaiters();
};

const beginStopRegexWorker = (entry: PooledRegexWorker): Promise<void> => {
  if (entry.exited) return Promise.resolve();
  if (entry.stopPromise !== undefined && entry.stopFailure === undefined)
    return entry.stopPromise;
  entry.stopFailure = undefined;
  entry.stopping = true;
  entry.busy = false;
  if (entry.idleTimer !== undefined) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  entry.worker.ref();
  let resolveStop!: () => void;
  let rejectStop!: (cause: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolveStop = resolve;
    rejectStop = reject;
  });
  entry.resolveStop = resolveStop;
  entry.rejectStop = rejectStop;
  entry.stopPromise = promise;
  void promise.catch(() => undefined);
  void entry.worker.terminate().then(
    () => {
      settleRegexWorkerExit(entry);
    },
    (cause: unknown) => {
      if (entry.exited || entry.rejectStop !== rejectStop) return;
      entry.stopping = false;
      entry.stopFailure = cause;
      entry.stopPromise = undefined;
      forgetRegexWorkerStop(entry);
      entry.worker.unref();
      rejectStop(cause);
    },
  );
  return promise;
};

const grantIdleRegexWorker = (
  entry: PooledRegexWorker,
  waiter: RegexWorkerWaiter,
): void => {
  entry.busy = true;
  if (entry.idleTimer !== undefined) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  entry.worker.ref();
  waiter.grant(entry);
};

let servingRegexWaiters = false;
let regexWaitersNeedService = false;

const serveRegexWaiters = (): void => {
  if (servingRegexWaiters) {
    regexWaitersNeedService = true;
    return;
  }
  servingRegexWaiters = true;
  try {
    do {
      regexWaitersNeedService = false;
      serveRegexWaitersNow();
    } while (regexWaitersNeedService);
  } finally {
    servingRegexWaiters = false;
  }
};

const serveRegexWaitersNow = (): void => {
  for (const entry of regexWorkerPool) {
    if (entry.stopFailure !== undefined && !entry.stopping)
      void beginStopRegexWorker(entry);
  }
  for (let i = 0; i < regexWorkerWaiters.length;) {
    const waiter = regexWorkerWaiters[i]!;
    const idle = regexWorkerPool.find(
      (entry) => isIdleRegexWorker(entry) && entry.heapMiB === waiter.heapMiB,
    );
    if (idle === undefined) {
      i += 1;
      continue;
    }
    regexWorkerWaiters.splice(i, 1);
    grantIdleRegexWorker(idle, waiter);
  }
  for (let i = 0; i < regexWorkerWaiters.length;) {
    if (regexWorkerPool.length < MAX_POOLED_REGEX_WORKERS) {
      const waiter = regexWorkerWaiters[i]!;
      regexWorkerWaiters.splice(i, 1);
      try {
        waiter.grant(spawnRegexWorker(waiter.heapMiB));
      } catch (cause: unknown) {
        waiter.fail(cause);
      }
      continue;
    }
    const reclaimable = regexWorkerPool.find((entry) =>
      isIdleRegexWorker(entry),
    );
    if (reclaimable !== undefined) void beginStopRegexWorker(reclaimable);
    break;
  }
};

const spawnRegexWorker = (heapMiB: number): PooledRegexWorker => {
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: heapMiB },
  });
  const entry: PooledRegexWorker = {
    worker,
    heapMiB,
    busy: true,
    exited: false,
    stopping: false,
  };
  worker.on("message", (message: unknown) => entry.onMessage?.(message));
  worker.on("error", (cause: Error & { code?: string }) => {
    const settle = entry.onError;
    settle?.(cause);
    void beginStopRegexWorker(entry);
  });
  worker.on("exit", (code: number) => {
    const settle = entry.onExit;
    settleRegexWorkerExit(entry);
    settle?.(code);
  });
  regexWorkerPool.push(entry);
  return entry;
};

const acquireRegexWorker = async (
  heapMiB: number,
  signal: AbortSignal | undefined,
): Promise<PooledRegexWorker | undefined> => {
  if (signal?.aborted) return undefined;
  const idle = regexWorkerPool.find(
    (entry) => isIdleRegexWorker(entry) && entry.heapMiB === heapMiB,
  );
  if (idle !== undefined) {
    idle.busy = true;
    if (idle.idleTimer !== undefined) clearTimeout(idle.idleTimer);
    idle.idleTimer = undefined;
    idle.worker.ref();
    return idle;
  }
  return new Promise<PooledRegexWorker | undefined>((resolve, reject) => {
    let abortSubscription: Disposable | undefined;
    const disposeAbort = (): void => {
      abortSubscription?.[Symbol.dispose]();
      abortSubscription = undefined;
    };
    const waiter: RegexWorkerWaiter = {
      heapMiB,
      grant: (entry: PooledRegexWorker) => {
        disposeAbort();
        resolve(entry);
      },
      fail: (cause: unknown) => {
        disposeAbort();
        reject(
          cause instanceof Error ? cause : new Error("Regex worker failed"),
        );
      },
    };
    const onAbort = (): void => {
      const index = regexWorkerWaiters.indexOf(waiter);
      if (index !== -1) regexWorkerWaiters.splice(index, 1);
      disposeAbort();
      resolve(undefined);
    };
    regexWorkerWaiters.push(waiter);
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
      } else {
        abortSubscription = addAbortListener(signal, onAbort);
      }
    }
    serveRegexWaiters();
  });
};

const armRegexWorkerIdleTimer = (entry: PooledRegexWorker): void => {
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = undefined;
    if (isIdleRegexWorker(entry)) void beginStopRegexWorker(entry);
  }, REGEX_WORKER_IDLE_MS);
  entry.idleTimer.unref();
};

const releaseRegexWorker = (entry: PooledRegexWorker): void => {
  entry.busy = false;
  clearRegexWorkerHandlers(entry);
  entry.worker.unref();
  serveRegexWaiters();
  if (isIdleRegexWorker(entry)) armRegexWorkerIdleTimer(entry);
};

const ensureRegexWorkerStopped = async (
  operation: string,
  entry: PooledRegexWorker,
): Promise<AnalysisOutputError | undefined> => {
  if (entry.exited && entry.stopFailure === undefined) return undefined;
  try {
    await beginStopRegexWorker(entry);
    return undefined;
  } catch (cause: unknown) {
    return regexWorkerStopFailure(operation, entry, cause);
  }
};

export interface RegexConfigurationSnapshot {
  readonly deadline: RegexMatchingDeadline;
  readonly heapRequest: RegexWorkerHeapRequest;
}

export const snapshotRegexConfiguration = (
  selectedDeadline: RegexMatchingDeadline = DEFAULT_REGEX_MATCHING_DEADLINE,
  selectedHeap: RegexWorkerHeapRequest = DEFAULT_REGEX_WORKER_HEAP_REQUEST,
): Result<RegexConfigurationSnapshot, ConfigurationError> =>
  readRuntimeSetting(() => ({
    deadline: {
      deadlineMs: selectedDeadline.deadlineMs,
      source: selectedDeadline.source,
    },
    heapRequest: {
      heapMiB: selectedHeap.heapMiB,
      source: selectedHeap.source,
    },
  }));

export const matchRegexValues = async (input: {
  readonly operation: string;
  readonly pattern: string;
  readonly caseSensitive: boolean;
  readonly values: readonly string[];
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: RegexMatchingDeadline | undefined;
  readonly heapRequest?: RegexWorkerHeapRequest | undefined;
}): Promise<Result<readonly number[], AnalysisError>> => {
  if (input.signal?.aborted)
    return err(cancelledBy(input.operation, input.signal));
  const admitted = snapshotRegexConfiguration(
    input.deadline,
    input.heapRequest,
  );
  if (!admitted.ok) return admitted;
  if (input.values.length === 0) {
    try {
      new RegExp(input.pattern, input.caseSensitive ? "u" : "iu");
    } catch (cause: unknown) {
      return err(
        invalidRegexPatternError(input.operation, errorMessage(cause)),
      );
    }
    return ok([]);
  }
  const { deadline, heapRequest } = admitted.value;
  const transfer = packRegexValues(input.values);
  const startedAt = performance.now();
  const queueSignal =
    input.signal === undefined
      ? AbortSignal.timeout(deadline.deadlineMs)
      : AbortSignal.any([
          input.signal,
          AbortSignal.timeout(deadline.deadlineMs),
        ]);
  let entry: PooledRegexWorker | undefined;
  try {
    entry = await acquireRegexWorker(heapRequest.heapMiB, queueSignal);
  } catch (cause: unknown) {
    return err(
      new AnalysisOutputError(input.operation, "Cannot start regex worker", {
        cause,
      }),
    );
  }
  if (entry === undefined)
    return err(
      input.signal?.aborted
        ? cancelledBy(input.operation, carriedReason(input.signal.reason))
        : regexMatchingDeadlineError(input.operation, deadline),
    );
  const pooled = entry;
  let reusable = false;
  let outcome: Result<readonly number[], AnalysisError>;
  try {
    outcome = await new Promise((resolve) => {
      let settled = false;
      const finish = (result: Result<readonly number[], AnalysisError>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
        resolve(result);
      };
      const onAbort = () =>
        finish(
          err(
            cancelledBy(input.operation, carriedReason(input.signal?.reason)),
          ),
        );
      const timer = setTimeout(
        () =>
          finish(err(regexMatchingDeadlineError(input.operation, deadline))),
        Math.max(0, deadline.deadlineMs - (performance.now() - startedAt)),
      );
      const listener =
        input.signal === undefined
          ? undefined
          : addAbortListener(input.signal, onAbort);
      if (input.signal?.aborted) {
        reusable = true;
        onAbort();
        return;
      }
      pooled.onMessage = (message: unknown) => {
        if (settled) return;
        const reply = parseWorkerReply(message, input.values.length);
        switch (reply.kind) {
          case "malformed":
            return finish(
              err(
                new AnalysisOutputError(
                  input.operation,
                  "Regex worker reply is malformed",
                ),
              ),
            );
          case "invalid_pattern":
            reusable = true;
            return finish(
              err(invalidRegexPatternError(input.operation, reply.reason)),
            );
          case "invalid_indices":
            return finish(
              err(
                new AnalysisOutputError(
                  input.operation,
                  "Regex worker returned invalid inventory indices",
                ),
              ),
            );
          case "matched":
            reusable = true;
            return finish(ok(reply.indices));
        }
      };
      pooled.onError = (cause: Error & { code?: string }) =>
        finish(
          err(
            cause.code === "ERR_WORKER_OUT_OF_MEMORY"
              ? regexWorkerHeapError(
                  input.operation,
                  cause,
                  heapForWorkerRequest(heapRequest),
                  heapRequest,
                )
              : new AnalysisOutputError(
                  input.operation,
                  `Regex worker failed: ${cause.message}`,
                  { cause },
                ),
          ),
        );
      pooled.onExit = (code: number) =>
        finish(
          err(
            new AnalysisOutputError(
              input.operation,
              `Regex worker exited without a result (${String(code)})`,
            ),
          ),
        );
      // A worker that failed or is stopping must not run this call's job.
      // A job whose deadline already expired while queueing is not sent either.
      if (
        pooled.exited ||
        pooled.stopping ||
        pooled.stopFailure !== undefined
      ) {
        finish(
          err(
            new AnalysisOutputError(
              input.operation,
              "Regex worker failed before its match started",
              {
                diagnostics: { worker_heap_mib: pooled.heapMiB },
              },
            ),
          ),
        );
      } else if (performance.now() - startedAt >= deadline.deadlineMs) {
        reusable = true;
        finish(err(regexMatchingDeadlineError(input.operation, deadline)));
      } else {
        pooled.worker.postMessage(
          {
            pattern: input.pattern,
            caseSensitive: input.caseSensitive,
            packed: transfer.packed,
          },
          transfer.transferList,
        );
      }
    });
  } catch (cause: unknown) {
    outcome = err(
      new AnalysisOutputError(input.operation, "Regex worker failed", {
        cause,
      }),
    );
  }
  const canReuse =
    reusable &&
    !pooled.exited &&
    !pooled.stopping &&
    pooled.stopFailure === undefined;
  if (canReuse) {
    releaseRegexWorker(pooled);
    return outcome;
  }
  clearRegexWorkerHandlers(pooled);
  const stopFailure = await ensureRegexWorkerStopped(input.operation, pooled);
  if (stopFailure !== undefined) {
    if (!outcome.ok) outcome.error.retainSecondaryFailure(stopFailure);
    else outcome = err(stopFailure);
  }
  return outcome;
};
