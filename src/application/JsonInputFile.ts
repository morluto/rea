import { addAbortListener } from "node:events";
import { strictUtf8Decoder } from "../domain/strictUtf8.js";
import { constants } from "node:buffer";
import { isAbortWithReason } from "../process/SignalAbort.js";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { getHeapStatistics } from "node:v8";

import { asStream, flushable, getManyValues, none } from "stream-chain";
import {
  jsonParser,
  type Token,
  type TokenConsumer,
  type TokenSource,
} from "stream-json/parser.js";
import streamValues from "stream-json/streamers/stream-values.js";
import streamArray from "stream-json/streamers/stream-array.js";

import {
  assertRegularFileActive,
  RegularFileChangedError,
  RegularFileOperationCancelled,
} from "../filesystem/RegularFile.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import { sealOwnedJsonInput } from "./OwnedJsonInput.js";
import {
  RegularFileReadFailure,
  withRegularFile,
  type RegularFileReadOptions,
} from "../process/RegularFileRead.js";
import {
  JSON_BYTE_ORDER_MARK_MESSAGE,
  JSON_INPUT_RESOURCE_REMEDIATION,
  parseUtf8Json,
} from "./Utf8JsonInput.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
  measuredHeapConstraint,
} from "../domain/analysisErrorCore.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { hostCapacityFacts } from "../domain/parseFailure.js";
import { err, ok, type Result } from "../domain/result.js";

type JsonInputFileFailure =
  | AnalysisInputError
  | AnalysisResourceConstraintError;
const READ_CHUNK_BYTES = 64 * 1024;
const PACKED_TOKEN_PART_CODE_UNITS = 64 * 1024;
const NATIVE_PARSE_READ_BUDGET = 8 * 1024 * 1024;

export class JsonInputPhysicalReadFailure extends Error {
  readonly _tag = "JsonInputPhysicalReadFailure";
  readonly physicalCause: unknown;
  constructor(physicalCause: unknown) {
    super("JSON input descriptor read failed");
    this.physicalCause = physicalCause;
  }
}

export class JsonInputCancellationFailure extends Error {
  readonly _tag = "JsonInputCancellationFailure";
  constructor(readonly reason: unknown) {
    super(
      reason instanceof Error ? reason.message : "JSON input read cancelled",
    );
  }
}

interface JsonInputPhysicalReadObservation {
  failure?: JsonInputPhysicalReadFailure;
}

const readPhysicalJsonInput = async <Value>(
  observation: JsonInputPhysicalReadObservation,
  read: () => Promise<Value>,
): Promise<Value> => {
  try {
    return await read();
  } catch (physicalCause: unknown) {
    const failure = new JsonInputPhysicalReadFailure(physicalCause);
    observation.failure = failure;
    throw failure;
  }
};

const withJsonInputFile = <Value>(
  path: string,
  operation: string,
  read: (
    handle: FileHandle,
    stats: Stats,
    physicalRead: JsonInputPhysicalReadObservation,
  ) => Promise<Result<Value, JsonInputFileFailure>>,
  options: Pick<RegularFileReadOptions, "signal" | "resources">,
): Promise<Result<Value, JsonInputFileFailure>> =>
  withRegularFile(
    path,
    async (handle, stats) => {
      const physicalRead: JsonInputPhysicalReadObservation = {};
      try {
        return await read(handle, stats, physicalRead);
      } catch (cause: unknown) {
        if (physicalRead.failure !== undefined) throw physicalRead.failure;
        const failure = jsonReadFailure(cause, operation, stats.size, path);
        if (failure !== undefined) return err(failure);
        throw cause;
      }
    },
    {
      ...options,
      cancellationFailure: (reason) => new JsonInputCancellationFailure(reason),
    },
  ).catch((cause: unknown) => {
    if (cause instanceof RegularFileReadFailure) throw cause.operationCause;
    throw cause;
  });

const withJsonInputPipeline = async <Value>(
  signal: AbortSignal | undefined,
  run: (signal?: AbortSignal) => Promise<Value>,
): Promise<Value> => {
  if (signal === undefined) return run();
  const controller = new AbortController();
  const cancel = (): void => {
    controller.abort(new JsonInputCancellationFailure(signal.reason));
  };
  let subscription: Disposable | undefined;
  if (signal.aborted) cancel();
  else subscription = addAbortListener(signal, cancel);
  try {
    return await run(controller.signal);
  } catch (cause: unknown) {
    if (
      controller.signal.aborted &&
      controller.signal.reason instanceof JsonInputCancellationFailure &&
      isOwnedJsonPipelineCancellation(cause, controller.signal.reason)
    )
      throw controller.signal.reason;
    throw cause;
  } finally {
    subscription?.[Symbol.dispose]();
  }
};

const isOwnedJsonPipelineCancellation = (
  cause: unknown,
  cancellation: JsonInputCancellationFailure,
): boolean => {
  const pending = [cause];
  const seen = new Set<AggregateError>();
  let owned = false;
  try {
    while (pending.length > 0) {
      const current = pending.pop();
      if (isAbortWithReason(current, cancellation)) {
        owned = true;
        continue;
      }
      if (
        current instanceof RegularFileOperationCancelled &&
        current.reason === cancellation.reason
      )
        continue;
      if (!(current instanceof AggregateError) || seen.has(current))
        return false;
      const failures: unknown = current.errors;
      if (!Array.isArray(failures)) return false;
      const count = failures.length;
      if (!Number.isSafeInteger(count) || count <= 0) return false;
      seen.add(current);
      for (let index = 0; index < count; index += 1)
        pending.push(failures[index]);
    }
    return owned;
  } catch {
    return false;
  }
};

export const nativeJsonParseRequiredBytes = (
  inputBytes: number,
  snapshot = false,
): number => (inputBytes * 72 + READ_CHUNK_BYTES) * (snapshot ? 2 : 1);

type JsonInputHeapSample = Pick<
  ReturnType<typeof getHeapStatistics>,
  "total_available_size" | "heap_size_limit"
>;

export interface JsonInputRuntimeProbes {
  readonly getHeapStatistics?: () => JsonInputHeapSample;
  readonly maxStringCodeUnits?: number;
}

const nativeParseFits = (
  inputBytes: number,
  snapshot = false,
  readHeap: () => JsonInputHeapSample = getHeapStatistics,
): boolean =>
  inputBytes <= NATIVE_PARSE_READ_BUDGET &&
  nativeJsonParseRequiredBytes(inputBytes, snapshot) <=
    readHeap().total_available_size;

export interface JsonObjectMemberReader {
  readonly mode: "value" | "array";
  readonly begin: () => void;
  readonly accept: (value: unknown) => void | Promise<void>;
  readonly reject: (cause: unknown) => void;
}

export const readJsonObjectFile = (
  path: string,
  operation: string,
  scans: readonly ReadonlyMap<string, JsonObjectMemberReader>[],
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  options: JsonObjectFileReadOptions = {},
): Promise<Result<void, JsonInputFileFailure>> =>
  withJsonInputFile(
    path,
    operation,
    async (handle, stats, physicalRead) => {
      let previousDigest: string | undefined;
      const native = await readNativeJson(
        handle,
        stats.size,
        path,
        operation,
        signal,
        false,
        physicalRead,
      );
      if (native !== undefined) {
        if (!native.ok) return native;
        const value = native.value;
        if (typeof value !== "object" || value === null || Array.isArray(value))
          return err(
            invalidJson(operation, "JSON document root must be an object"),
          );
        for (const members of scans)
          for (const [key, member] of members) {
            if (!Object.hasOwn(value, key)) continue;
            assertRegularFileActive(signal);
            member.begin();
            const selected: unknown = Reflect.get(value, key);
            if (member.mode === "array" && !Array.isArray(selected)) {
              member.reject(
                new TypeError(`JSON member ${key} must be an array`),
              );
              continue;
            }
            for (const item of member.mode === "array" &&
            Array.isArray(selected)
              ? selected
              : [selected]) {
              assertRegularFileActive(signal);
              try {
                await member.accept(item);
              } catch (cause: unknown) {
                member.reject(cause);
              }
            }
          }
        return ok(undefined);
      }
      const combined =
        options.combineScans === true &&
        scans.length > 1 &&
        nativeJsonParseRequiredBytes(stats.size, true) <=
          getHeapStatistics().total_available_size
          ? combinedReaders(scans)
          : undefined;
      for (const members of combined === undefined ? scans : [combined]) {
        const hash = createHash("sha256");
        let rootObject = false;
        let depth = 0;
        let key: string | undefined;
        let consume:
          | ((token: Token) => typeof none | Promise<typeof none>)
          | undefined;
        const pack = packJsonScalars(operation, stats.size, path);
        await withJsonInputPipeline(signal, (pipelineSignal) =>
          pipeline(
            decodedChunks(
              handle,
              stats.size,
              path,
              operation,
              signal,
              (bytes) => {
                hash.update(bytes);
              },
              physicalRead,
            ),
            selectedJsonTokenStream(
              operation,
              stats.size,
              path,
              signal,
              (fragment): typeof none | Promise<typeof none> => {
                const token = pack(fragment);
                if (token === none) return none;
                const opens =
                  token.name === "startObject" || token.name === "startArray";
                const closes =
                  token.name === "endObject" || token.name === "endArray";
                if (depth === 0) {
                  rootObject = token.name === "startObject";
                } else if (
                  rootObject &&
                  depth === 1 &&
                  token.name === "keyValue"
                ) {
                  key = token.value;
                } else if (rootObject && depth === 1 && !closes) {
                  const member =
                    key === undefined ? undefined : members.get(key);
                  consume = undefined;
                  if (member !== undefined) {
                    member.begin();
                    if (
                      member.mode === "array" &&
                      token.name !== "startArray"
                    ) {
                      member.reject(
                        new TypeError(`JSON member ${key} must be an array`),
                      );
                    } else {
                      consume = memberConsumer(
                        member,
                        operation,
                        stats.size,
                        path,
                      );
                    }
                  }
                  key = undefined;
                }
                const selected = consume;
                if (opens) depth += 1;
                if (closes) depth -= 1;
                if (rootObject && depth === 1 && token.name !== "keyValue")
                  consume = undefined;
                if (selected === undefined) return none;
                return selected(token);
              },
            ),
            pipelineSignal === undefined ? {} : { signal: pipelineSignal },
          ),
        );
        if (!rootObject)
          return err(
            invalidJson(operation, "JSON document root must be an object"),
          );
        const digest = hash.digest("hex");
        if (previousDigest !== undefined && digest !== previousDigest)
          throw new RegularFileChangedError(path);
        previousDigest = digest;
      }
      if (combined !== undefined) {
        const verification = createHash("sha256");
        for await (const _ of decodedChunks(
          handle,
          stats.size,
          path,
          operation,
          signal,
          (bytes) => {
            verification.update(bytes);
          },
          physicalRead,
        )) {
        }
        if (verification.digest("hex") !== previousDigest)
          throw new RegularFileChangedError(path);
      }
      return ok(undefined);
    },
    {
      signal,
      ...(resources === undefined ? {} : { resources }),
    },
  );

export interface JsonObjectFileReadOptions {
  readonly combineScans?: boolean;
}

const combinedReaders = (
  scans: readonly ReadonlyMap<string, JsonObjectMemberReader>[],
): ReadonlyMap<string, JsonObjectMemberReader> | undefined => {
  const combined = new Map<string, JsonObjectMemberReader>();
  for (const scan of scans)
    for (const [key, reader] of scan) {
      if (combined.has(key)) return undefined;
      combined.set(key, reader);
    }
  return combined;
};

const memberConsumer = (
  member: JsonObjectMemberReader,
  operation: string,
  size: number,
  path: string,
) => {
  let admit = admitJsonAssembly(operation, size, path);
  const streamer: TokenConsumer<{ readonly value: unknown }> =
    member.mode === "array" ? streamArray() : streamValues();
  return (token: Token): typeof none | Promise<typeof none> => {
    const row = streamer(admit(token));
    if (row === none) return none;
    if (typeof row !== "object" || row === null || !("value" in row))
      throw new Error("Unexpected JSON member parser result");
    admit = admitJsonAssembly(operation, size, path);
    try {
      const accepted = member.accept(row.value);
      if (accepted instanceof Promise)
        return accepted.then(
          () => none,
          (cause: unknown) => {
            member.reject(cause);
            return none;
          },
        );
    } catch (cause: unknown) {
      member.reject(cause);
    }
    return none;
  };
};

export const readJsonInputFile = (
  path: string,
  operation: string,
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  snapshot = false,
  runtime?: JsonInputRuntimeProbes,
): Promise<Result<unknown, JsonInputFileFailure>> => {
  const readHeap = runtime?.getHeapStatistics ?? getHeapStatistics;
  const maxStringCodeUnits =
    runtime?.maxStringCodeUnits ?? constants.MAX_STRING_LENGTH;
  return withJsonInputFile(
    path,
    operation,
    async (handle, stats, physicalRead) => {
      let found = false;
      let value: unknown;
      const native = await readNativeJson(
        handle,
        stats.size,
        path,
        operation,
        signal,
        snapshot,
        physicalRead,
        readHeap,
      );
      if (native !== undefined)
        return native.ok && snapshot
          ? await sealOwnedJsonInput(native.value, operation, signal)
          : native;
      const tokenize = createDecodedJsonTokenizer();
      const pack = packJsonScalars(operation, stats.size, path, {
        readHeap,
        maxStringCodeUnits,
      });
      const admit = admitJsonAssembly(
        operation,
        stats.size,
        path,
        snapshot ? 2 : 1,
        readHeap,
      );
      const assemble = streamValues();
      await withJsonInputPipeline(signal, (pipelineSignal) =>
        pipeline(
          decodedChunks(
            handle,
            stats.size,
            path,
            operation,
            signal,
            undefined,
            physicalRead,
          ),
          asStream(
            flushable((chunk: string | typeof none): typeof none => {
              const batch = classifyJsonTokens(
                () => tokenize(chunk),
                operation,
                stats.size,
                path,
              );
              if (batch === none) return none;
              for (const fragment of getManyValues(batch)) {
                const token = pack(fragment);
                if (token === none) continue;
                const row = assemble(admit(token));
                if (row === none) continue;
                if (
                  found ||
                  typeof row !== "object" ||
                  row === null ||
                  !("key" in row) ||
                  row.key !== 0 ||
                  !("value" in row)
                )
                  throw new Error("Unexpected JSON parser result");
                found = true;
                value = row.value;
              }
              return none;
            }),
          ),
          pipelineSignal === undefined ? {} : { signal: pipelineSignal },
        ),
      );
      return found
        ? snapshot
          ? await sealOwnedJsonInput(value, operation, signal)
          : ok(value)
        : err(invalidJson(operation, "JSON document is empty"));
    },
    {
      signal,
      ...(resources === undefined ? {} : { resources }),
    },
  );
};

const JSON_TOKENIZER_OPTIONS = {
  jsonStreaming: false,
  streamValues: false,
  packKeys: false,
  packStrings: false,
  packNumbers: false,
};

const createDecodedJsonTokenizer = () =>
  jsonParser(JSON_TOKENIZER_OPTIONS) as (
    chunk: string | typeof none,
  ) => ReturnType<TokenSource>;

const classifyJsonTokens = <Value>(
  tokenize: () => Value,
  operation: string,
  size: number,
  path: string,
): Value => {
  try {
    return tokenize();
  } catch (cause: unknown) {
    const failure = jsonReadFailure(cause, operation, size, path);
    if (failure !== undefined) throw failure;
    if (cause instanceof Error && cause.constructor === Error)
      throw invalidJson(operation, cause.message, { cause });
    throw cause;
  }
};

const selectedJsonTokenStream = (
  operation: string,
  size: number,
  path: string,
  signal: AbortSignal | undefined,
  consume: (token: Token) => typeof none | Promise<typeof none>,
) => {
  const tokenize = createDecodedJsonTokenizer();
  return asStream(
    flushable(async (chunk: string | typeof none) => {
      const tokens = classifyJsonTokens(
        () => tokenize(chunk),
        operation,
        size,
        path,
      );
      if (tokens === none) return none;
      for (const token of getManyValues(tokens)) {
        const accepted = consume(token);
        if (accepted !== none) {
          await accepted;
          assertRegularFileActive(signal);
        }
      }
      return none;
    }),
  );
};

const jsonReadFailure = (
  cause: unknown,
  operation: string,
  size: number,
  path: string,
): JsonInputFileFailure | undefined => {
  if (
    cause instanceof AnalysisInputError ||
    cause instanceof AnalysisResourceConstraintError
  )
    return cause;
  if (cause instanceof Error && hostCapacityFacts(cause).stringLimit)
    return new AnalysisResourceConstraintError(
      operation,
      "memory",
      "An individual JSON string or number token exceeds the runtime string limit",
      {
        input_path: path,
        input_file_bytes: size,
        max_string_code_units: constants.MAX_STRING_LENGTH,
      },
      {
        cause,
        ...fixedAllowanceOptions(
          "The JavaScript runtime single-string length limit",
          "parser",
          {
            limit: constants.MAX_STRING_LENGTH,
            unit: "code_units",
            narrowing:
              "For Evidence workflows, re-analyze a smaller selection of the original target and use its complete Evidence instead of splitting JSON text or trimming fields.",
          },
        ),
      },
    );
  return undefined;
};

const packJsonScalars = (
  operation: string,
  inputFileBytes: number,
  path: string,
  options: {
    readonly readHeap?: () => JsonInputHeapSample;
    readonly maxStringCodeUnits?: number;
  } = {},
) => {
  const readHeap = options.readHeap ?? getHeapStatistics;
  const maxStringCodeUnits =
    options.maxStringCodeUnits ?? constants.MAX_STRING_LENGTH;
  let kind: "keyValue" | "stringValue" | "numberValue" | undefined;
  let length = 0;
  let value = "";
  let parts: string | string[] = "";
  let partLength = 0;
  const appendPart = (part: string): void => {
    if (typeof parts !== "string") parts.push(part);
    else parts = parts === "" ? part : [parts, part];
    partLength += part.length;
  };
  const takeParts = (): string => {
    const text = typeof parts === "string" ? parts : parts.join("");
    parts = "";
    partLength = 0;
    return text;
  };
  return (token: Token): Token | typeof none => {
    if (typeof token !== "object" || token === null || !("name" in token))
      throw new Error("Unexpected JSON parser token");
    switch (token.name) {
      case "startKey":
      case "startString":
        kind = token.name === "startKey" ? "keyValue" : "stringValue";
        break;
      case "startNumber":
        kind = "numberValue";
        break;
      case "numberChunk":
      case "stringChunk":
        if (
          kind === undefined ||
          !("value" in token) ||
          typeof token.value !== "string"
        )
          throw new Error("Unexpected JSON scalar fragment");
        length += token.value.length;
        if (length > maxStringCodeUnits)
          throw new RangeError("Invalid string length");
        appendPart(token.value);
        if (partLength >= PACKED_TOKEN_PART_CODE_UNITS) {
          requireStringAssemblyHeadroom(
            operation,
            inputFileBytes,
            path,
            length,
            readHeap,
          );
          value += takeParts();
        }
        break;
      case "endKey":
      case "endString":
      case "endNumber": {
        if (kind === undefined) throw new Error("Unexpected JSON scalar end");
        requireStringAssemblyHeadroom(
          operation,
          inputFileBytes,
          path,
          length,
          readHeap,
        );
        const packed = { name: kind, value: value + takeParts() };
        kind = undefined;
        length = 0;
        value = "";
        return packed;
      }
      default:
        return token;
    }
    return none;
  };
};

const admitJsonAssembly = (
  operation: string,
  inputFileBytes: number,
  path: string,
  retainedMultiplier = 1,
  readHeap: () => JsonInputHeapSample = getHeapStatistics,
) => {
  let projectedBytes = 0;
  let nextCheck = 0;
  return (token: Token): Token => {
    if (typeof token !== "object" || token === null || !("name" in token))
      throw new Error("Unexpected JSON assembly token");
    if (token.name === "startObject" || token.name === "startArray") {
      projectedBytes += 128;
    } else if (token.name === "keyValue" || token.name === "stringValue") {
      if (!("value" in token) || typeof token.value !== "string")
        throw new Error("Unexpected packed JSON string");
      projectedBytes += 64 + token.value.length * 2;
    } else if (
      token.name === "numberValue" ||
      token.name === "nullValue" ||
      token.name === "trueValue" ||
      token.name === "falseValue"
    ) {
      projectedBytes += 64;
    }
    if (projectedBytes >= nextCheck) {
      const heap = readHeap();
      const requiredBytes =
        projectedBytes * retainedMultiplier + READ_CHUNK_BYTES;
      if (requiredBytes > heap.total_available_size)
        throw measuredHeapConstraint(
          operation,
          "Insufficient heap headroom to materialize the complete JSON value",
          {
            input_path: path,
            input_file_bytes: inputFileBytes,
            projected_value_bytes: projectedBytes,
            assembly_headroom_bytes: requiredBytes,
            available_heap_bytes: heap.total_available_size,
            heap_size_limit_bytes: heap.heap_size_limit,
          },
          JSON_INPUT_RESOURCE_REMEDIATION,
        );
      nextCheck = projectedBytes + READ_CHUNK_BYTES;
    }
    return token;
  };
};

const requireStringAssemblyHeadroom = (
  operation: string,
  inputFileBytes: number,
  path: string,
  stringCodeUnits: number,
  readHeap: () => JsonInputHeapSample = getHeapStatistics,
): void => {
  if (stringCodeUnits < PACKED_TOKEN_PART_CODE_UNITS) return;
  const heap = readHeap();
  const requiredBytes = 2 * (stringCodeUnits + PACKED_TOKEN_PART_CODE_UNITS);
  if (requiredBytes > heap.total_available_size)
    throw measuredHeapConstraint(
      operation,
      "Insufficient heap headroom to assemble a complete JSON string",
      {
        input_path: path,
        input_file_bytes: inputFileBytes,
        string_code_units: stringCodeUnits,
        string_assembly_headroom_bytes: requiredBytes,
        available_heap_bytes: heap.total_available_size,
        heap_size_limit_bytes: heap.heap_size_limit,
      },
      JSON_INPUT_RESOURCE_REMEDIATION,
    );
};

async function* decodedChunks(
  handle: FileHandle,
  admittedBytes: number,
  path: string,
  operation: string,
  signal: AbortSignal | undefined,
  observe?: (bytes: Uint8Array) => void,
  physicalRead: JsonInputPhysicalReadObservation = {},
): AsyncGenerator<string> {
  const decoder = strictUtf8Decoder("preserve");
  let leading = true;
  const checked = (text: string): string => {
    if (leading && text.length > 0) {
      leading = false;
      if (text.startsWith("\uFEFF"))
        throw invalidJson(operation, JSON_BYTE_ORDER_MARK_MESSAGE, {
          userMessage: JSON_BYTE_ORDER_MARK_MESSAGE,
        });
    }
    return text;
  };
  const decode = (
    bytes?: Uint8Array,
    options?: Parameters<typeof decoder.decode>[1],
  ): string => {
    try {
      return decoder.decode(bytes, options);
    } catch (cause: unknown) {
      if (
        cause instanceof TypeError &&
        "code" in cause &&
        cause.code === "ERR_ENCODING_INVALID_ENCODED_DATA"
      )
        throw invalidJson(operation, "JSON input is not valid UTF-8", {
          cause,
        });
      throw cause;
    }
  };
  const bytes = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let observedBytes = 0;
  while (true) {
    assertRegularFileActive(signal);
    const read = await readPhysicalJsonInput(physicalRead, () =>
      handle.read(
        bytes,
        0,
        Math.min(bytes.length, admittedBytes - observedBytes + 1),
        observedBytes,
      ),
    );
    assertRegularFileActive(signal);
    if (read.bytesRead === 0) break;
    observedBytes += read.bytesRead;
    if (observedBytes > admittedBytes) throw new RegularFileChangedError(path);
    const chunk = bytes.subarray(0, read.bytesRead);
    observe?.(chunk);
    yield checked(decode(chunk, { stream: true }));
  }
  if (observedBytes !== admittedBytes) throw new RegularFileChangedError(path);
  yield checked(decode());
}

const readPrefix = async (
  handle: FileHandle,
  size: number,
  signal: AbortSignal | undefined,
  physicalRead: JsonInputPhysicalReadObservation,
): Promise<{ readonly bytes: Buffer; readonly complete: boolean }> => {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < bytes.length) {
    assertRegularFileActive(signal);
    const read = await readPhysicalJsonInput(physicalRead, () =>
      handle.read(bytes, offset, bytes.length - offset, null),
    );
    assertRegularFileActive(signal);
    if (read.bytesRead === 0)
      return { bytes: bytes.subarray(0, offset), complete: true };
    offset += read.bytesRead;
  }
  return { bytes, complete: false };
};

const readNativeJson = async (
  handle: FileHandle,
  size: number,
  path: string,
  operation: string,
  signal?: AbortSignal,
  snapshot = false,
  physicalRead: JsonInputPhysicalReadObservation = {},
  readHeap: () => JsonInputHeapSample = getHeapStatistics,
): Promise<Result<unknown, JsonInputFileFailure> | undefined> => {
  if (!nativeParseFits(size, snapshot, readHeap)) return undefined;
  const prefix = await readPrefix(handle, size + 1, signal, physicalRead);
  if (!prefix.complete || prefix.bytes.length !== size)
    throw new RegularFileChangedError(path);
  const parsed = parseUtf8Json(
    prefix.bytes,
    operation,
    path,
    "json-file-input",
  );
  return parsed.ok
    ? ok(parsed.value)
    : err(
        invalidJson(operation, parsed.error, {
          cause: parsed.cause,
          ...(parsed.userMessage === undefined
            ? {}
            : { userMessage: parsed.userMessage }),
        }),
      );
};

const invalidJson = (
  operation: string,
  message: string,
  options?: { readonly cause?: unknown; readonly userMessage?: string },
): AnalysisInputError =>
  new AnalysisInputError(operation, options, [
    { path: [], reason: "invalid_format", expected: "JSON", message },
  ]);
