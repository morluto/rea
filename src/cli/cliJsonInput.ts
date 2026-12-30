import { finalizedResult, runOwned } from "../providers/runOwned.js";
import { addAbortListener } from "node:events";
import { isAbortOf } from "../process/SignalAbort.js";
import type { Readable } from "node:stream";
import { getHeapStatistics } from "node:v8";

import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { localPathStringSchema } from "../domain/localPath.js";

import { sealOwnedJsonInput } from "../application/OwnedJsonInput.js";
import {
  JsonInputCancellationFailure,
  JsonInputPhysicalReadFailure,
  readJsonInputFile,
  nativeJsonParseRequiredBytes,
} from "../application/JsonInputFile.js";
import { NonRegularFileReadError } from "../filesystem/RegularFile.js";
import {
  RegularFileCleanupFailure,
  regularFileCancellation,
} from "../filesystem/OwnedRegularFile.js";
import { registerCliScopeCleanup } from "./cliResources.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import { ArtifactResourceScope } from "../resources/index.js";
import {
  AnalysisAccessDeniedError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
  measuredHeapConstraint,
  cancelledBy,
  carriedReason,
  isAborted,
} from "../domain/analysisErrorCore.js";
import { CliInputFailure } from "../cliLogging.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { err, ok, type Result } from "../domain/result.js";
import { isRecord } from "../kernel/isRecord.js";
import { safeParseJson } from "../domain/safeJson.js";
import {
  JSON_INPUT_RESOURCE_REMEDIATION,
  parseUtf8Json,
} from "../application/Utf8JsonInput.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";

const retainJsonInput = registerCliScopeCleanup(
  "json-input",
  "JSON input cleanup failed",
);

type CliJsonInputFailure = {
  readonly ok: false;
  readonly kind: "invalid-inline" | "input-failure";
  readonly error: CliInputFailure;
};

const inputFailure = (
  analysis: AnalysisError,
  source?: CliInputFailure["source"],
  callerLifetime?: CliInputFailure["callerLifetime"],
): CliJsonInputFailure => ({
  ok: false,
  kind: "input-failure",
  error: new CliInputFailure(analysis, source, callerLifetime),
});

export const parseCliJsonInput = async (
  value: string,
  operation: string,
  signal?: AbortSignal,
  options?: {
    readonly source?: "file-or-stdin";
    readonly snapshot?: boolean;
    readonly stdin?: Readable;
  },
): Promise<
  { readonly ok: true; readonly value: unknown } | CliJsonInputFailure
> => {
  const cancelled = (cause: unknown) =>
    inputFailure(cancelledBy(operation, carriedReason(cause)));
  if (isAborted(signal)) return cancelled(signal.reason);
  const resources = new ArtifactResourceScope();
  const allowInline = options?.source === undefined;
  try {
    const inline = allowInline ? safeParseJson(value) : undefined;
    if (inline?.ok) {
      if (!options?.snapshot) return { ok: true, value: inline.value };
      const sealed = await sealOwnedJsonInput(inline.value, operation, signal);
      return sealed.ok ? sealed : inputFailure(sealed.error);
    }
    const parsed =
      value === "-"
        ? await readCliJsonStdin(operation, signal, options)
        : await readJsonInputFile(
            value,
            operation,
            signal,
            resources,
            options?.snapshot ?? false,
          );
    const finalized = finalizedResult(
      await runOwned(async () => parsed, {
        providerId: "rea",
        operation,
        signal,
        diagnostics: () => undefined,
      }),
    );
    return finalized.ok
      ? finalized
      : inputFailure(
          finalized.error,
          parsed.ok
            ? undefined
            : {
                path: value,
                reason:
                  parsed.error._tag === "AnalysisInputError"
                    ? "invalid-json"
                    : "too-large",
              },
        );
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure) {
      retainJsonInput(resources);
      return jsonFileCleanupError(value, operation, cause);
    }
    if (cause instanceof JsonInputCancellationFailure)
      return cancelled(cause.reason);
    if (
      !(cause instanceof JsonInputPhysicalReadFailure) &&
      isAbortOf(cause, signal)
    )
      return cancelled(signal.reason);
    return jsonFileReadError(
      value,
      operation,
      observeReadFailure(cause),
      allowInline,
    );
  }
};

const DEFAULT_MAX_STDIN_BYTES = 8 * 1024 * 1024;

const readCliJsonStdin = async (
  operation: string,
  signal?: AbortSignal,
  options?: {
    readonly snapshot?: boolean;
    readonly stdin?: Readable;
  },
): Promise<
  Result<unknown, AnalysisInputError | AnalysisResourceConstraintError>
> => {
  const stream = options?.stdin ?? process.stdin;
  const maxBytes = DEFAULT_MAX_STDIN_BYTES;
  let buffer = Buffer.alloc(0);
  let totalBytes = 0;
  const requireHeadroom = (): void => {
    const heap = getHeapStatistics();
    const requiredBytes = nativeJsonParseRequiredBytes(
      totalBytes,
      options?.snapshot,
    );
    if (requiredBytes > heap.total_available_size)
      throw measuredHeapConstraint(
        operation,
        "Insufficient heap headroom to read and parse the complete JSON stdin document",
        {
          input_path: "-",
          input_bytes: totalBytes,
          required_heap_bytes: requiredBytes,
          available_heap_bytes: heap.total_available_size,
          heap_size_limit_bytes: heap.heap_size_limit,
        },
        JSON_INPUT_RESOURCE_REMEDIATION,
      );
  };
  const abort =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => {
          stream.destroy(new JsonInputCancellationFailure(signal.reason));
        });
  try {
    try {
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        const offset = totalBytes;
        totalBytes +=
          typeof chunk === "string"
            ? Buffer.byteLength(chunk)
            : chunk.byteLength;
        if (totalBytes > maxBytes)
          return err(
            new AnalysisResourceConstraintError(
              operation,
              "memory",
              "JSON input exceeds the maximum allowed stdin size",
              {
                input_path: "-",
                input_bytes: totalBytes,
                max_stdin_bytes: maxBytes,
              },
              fixedAllowanceOptions("The CLI JSON stdin allowance", "input", {
                limit: maxBytes,
                unit: "bytes",
                narrowing: "Pass a local JSON file path as the argument.",
              }),
            ),
          );
        requireHeadroom();
        if (totalBytes > buffer.length) {
          const capacity = Math.min(
            maxBytes,
            Math.max(totalBytes, buffer.length * 2),
          );
          const grown = Buffer.alloc(capacity);
          buffer.copy(grown, 0, 0, offset);
          buffer = grown;
        }
        if (typeof chunk === "string") buffer.write(chunk, offset);
        else
          buffer.set(
            chunk instanceof Uint8Array ? chunk : Buffer.from(chunk),
            offset,
          );
      }
    } catch (cause: unknown) {
      if (
        cause instanceof JsonInputCancellationFailure ||
        isAbortOf(cause, signal)
      )
        throw cause;
      if (cause instanceof AnalysisResourceConstraintError) return err(cause);
      throw new JsonInputPhysicalReadFailure(cause);
    } finally {
      abort?.[Symbol.dispose]();
    }
    signal?.throwIfAborted();
    requireHeadroom();
    const parsed = parseUtf8Json(
      buffer.subarray(0, totalBytes),
      operation,
      "-",
    );
    if (!parsed.ok)
      return err(
        new AnalysisInputError(
          operation,
          {
            cause: parsed.cause,
            ...(parsed.userMessage === undefined
              ? {}
              : { userMessage: parsed.userMessage }),
          },
          [
            {
              path: [],
              reason: "invalid_format",
              expected: "JSON",
              ...(parsed.userMessage === undefined
                ? {}
                : { message: parsed.userMessage }),
            },
          ],
        ),
      );
    return options?.snapshot
      ? await sealOwnedJsonInput(parsed.value, operation, signal)
      : ok(parsed.value);
  } catch (cause: unknown) {
    if (cause instanceof AnalysisResourceConstraintError) return err(cause);
    throw cause;
  }
};

const URL_REFERENCE_SOURCE = "(?:[Ff][Ii][Ll][Ee]:|[A-Za-z][A-Za-z0-9+.-]+://)";
const URL_REFERENCE = new RegExp(`^${URL_REFERENCE_SOURCE}`, "u");

export const cliJsonCallerPathSchema = localPathStringSchema
  .regex(/\S/u, "must be a nonblank local path")
  .regex(
    new RegExp(`^(?!${URL_REFERENCE_SOURCE})`, "u"),
    "must be a local path, not a URL",
  );

export const resolveCliJsonPaths = (
  value: unknown,
  paths: ReadonlyArray<ReadonlyArray<string>>,
): unknown => {
  let resolved = value;
  for (const keys of paths) resolved = resolveJsonPath(resolved, keys);
  return resolved;
};

export const selectCliJsonPaths = (
  value: unknown,
  paths: ReadonlyArray<ReadonlyArray<string>>,
): readonly string[] =>
  paths.flatMap((keys) => {
    const selected = keys.reduce<unknown>(
      (parent, key) => (isRecord(parent) ? parent[key] : undefined),
      value,
    );
    return typeof selected === "string" && !URL_REFERENCE.test(selected)
      ? [selected]
      : [];
  });

const resolveJsonPath = (
  value: unknown,
  keys: ReadonlyArray<string>,
): unknown => {
  const [head, ...tail] = keys;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const entries = Object.entries(value).map(
    ([key, entry]: readonly [string, unknown]): readonly [string, unknown] => {
      if (key !== head) return [key, entry];
      if (tail.length === 0)
        return [
          key,
          typeof entry === "string" &&
          entry.trim().length > 0 &&
          !URL_REFERENCE.test(entry)
            ? absoluteCallerPath(entry)
            : entry,
        ];
      return [key, resolveJsonPath(entry, tail)];
    },
  );
  return Object.fromEntries(entries);
};

const cannotBeAnExistingFile = (code: string | undefined): boolean =>
  code === "ENOENT" || code === "ENAMETOOLONG" || code === "ENOTDIR";

const hasExplicitJsonFileExtension = (value: string): boolean =>
  value.toLowerCase().endsWith(".json");

const jsonFileCleanupError = (
  path: string,
  operation: string,
  failure: RegularFileCleanupFailure,
): CliJsonInputFailure => {
  const cleanup = new ProviderCleanupError(
    "json-input-file",
    [path],
    {
      reason:
        failure.cleanupCause instanceof Error
          ? failure.cleanupCause.message
          : "file close failed",
    },
    {
      operation,
      cause: failure,
      remediationAction:
        "Review the pending cleanup for the reported JSON input and confirm the file handle is closed before retrying.",
    },
  );
  const primary = jsonFileCleanupPrimary(path, operation, failure);
  return inputFailure(
    primary === undefined
      ? cleanup
      : analysisErrorWithCleanupFailure(primary, cleanup, operation),
    { path },
    "invocation",
  );
};

const jsonFileCleanupPrimary = (
  path: string,
  operation: string,
  failure: RegularFileCleanupFailure,
): AnalysisError | undefined => {
  const cancellation = regularFileCancellation(failure);
  const { outcome } = failure;
  if (outcome.kind === "failed") {
    const { cause } = outcome;
    if (cancellation !== undefined)
      return cancelledBy(operation, carriedReason(cancellation.reason));
    if (cause instanceof AnalysisError) return cause;
    if (cause instanceof JsonInputCancellationFailure)
      return cancelledBy(operation, carriedReason(cause.reason));
    return jsonFileReadFailure(path, operation, observeReadFailure(cause));
  }
  const decoded = outcome.value as
    | { readonly ok?: unknown; readonly error?: unknown }
    | undefined;
  if (decoded?.ok === false && decoded.error instanceof AnalysisError)
    return decoded.error;
  return cancellation === undefined
    ? undefined
    : cancelledBy(operation, carriedReason(cancellation.reason));
};

const observeReadFailure = (failure: unknown) => {
  const physical = failure instanceof JsonInputPhysicalReadFailure;
  const cause = physical ? failure.physicalCause : failure;
  return { physical, cause, code: reportedSystemCode(cause) };
};

const jsonFileReadError = (
  path: string,
  operation: string,
  failure: ReturnType<typeof observeReadFailure>,
  allowInline: boolean,
): CliJsonInputFailure => {
  if (!failure.physical) {
    if (
      allowInline &&
      ["{", "["].includes(path.trimStart()[0] ?? "") &&
      cannotBeAnExistingFile(failure.code) &&
      !hasExplicitJsonFileExtension(path)
    )
      return {
        ok: false,
        kind: "invalid-inline",
        error: new CliInputFailure(
          new AnalysisInputError(operation, undefined, [
            { path: [], reason: "invalid_format", expected: "JSON" },
          ]),
        ),
      };
    if (!(failure.cause instanceof Error) || failure.code === undefined)
      throw failure.cause;
  }
  return inputFailure(jsonFileReadFailure(path, operation, failure), {
    path,
    reason: "read-failed",
  });
};

const jsonFileReadFailure = (
  path: string,
  operation: string,
  { cause, code }: ReturnType<typeof observeReadFailure>,
): AnalysisInputError | AnalysisAccessDeniedError => {
  if ((code === "EACCES" || code === "EPERM") && cause instanceof Error)
    return new AnalysisAccessDeniedError(operation, path, code, { cause });
  const userMessage = path === "-" ? undefined : jsonInputPathMessage(code);
  return new AnalysisInputError(
    operation,
    userMessage === undefined
      ? { cause }
      : {
          cause,
          userMessage,
          conformsToInputContract: true,
          remediationAction:
            "Check the input path and retry with a regular JSON file.",
        },
    [readFailureIssue(path, cause, code)],
  );
};

const jsonInputPathMessage = (code: string | undefined): string | undefined => {
  switch (code) {
    case "ENOENT":
      return "The JSON input file was not found (ENOENT).";
    case "ENOTDIR":
      return "A parent of the JSON input path is not a directory (ENOTDIR).";
    case "EISDIR":
      return "The JSON input path points to a directory (EISDIR).";
    case "ENOTFILE":
      return "The JSON input path does not point to a regular file (ENOTFILE).";
    default:
      return undefined;
  }
};

const readFailureIssue = (
  path: string,
  cause: unknown,
  code: string | undefined,
) => {
  const suffix = code === undefined ? "" : ` (${code})`;
  return {
    path: [],
    reason: "invalid_value" as const,
    message:
      cause instanceof NonRegularFileReadError && code === "ENOTFILE"
        ? `The JSON input must be a regular file${suffix}: ${path}`
        : `The JSON input file could not be read${suffix}: ${path}`,
  };
};
