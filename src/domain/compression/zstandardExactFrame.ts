import { reportedSystemCode } from "../../kernel/reportedSystemCode.js";
import { constants as bufferConstants } from "node:buffer";
import { promisify } from "node:util";
import {
  constants,
  zstdCompressSync,
  zstdDecompress,
  zstdDecompressSync,
} from "node:zlib";
import { nodeCodecResult } from "../../kernel/nodeCodecResult.js";
import { err, ok, type Result } from "../result.js";
import { hostRangeErrorKind } from "../parseFailure.js";
import type { ConfigurationError } from "../configurationErrors.js";
import {
  currentZstandardFrameAllowance,
  type ZstandardFrameAllowance,
  type ZstandardFrameSource,
  zstandardWorkLimitFacts,
} from "./zstandardFrameAllowance.js";
import {
  ZSTANDARD_MAGIC_BYTES,
  ZSTANDARD_TRUNCATION_REASONS,
  zstandardFrameMagicStatus,
  zstandardFrameReads,
  type ZstandardFrameKind,
  type ZstandardTruncationReason,
} from "./zstandardFrameWire.js";

export const ZSTANDARD_WINDOW_LOG_MAX = 27;

export const ZSTANDARD_FRAME_REASONS = [
  ...ZSTANDARD_TRUNCATION_REASONS,
  "trailing_bytes",
  "work_limit",
  "malformed",
  "output_limit",
  "invalid_allowance",
] as const;

export type ZstandardFrameReason = (typeof ZSTANDARD_FRAME_REASONS)[number];

const ZSTANDARD_TRUNCATION_REASON_SET: ReadonlySet<ZstandardFrameReason> =
  new Set(ZSTANDARD_TRUNCATION_REASONS);

export const isZstandardTruncationReason = (
  reason: ZstandardFrameReason,
): reason is ZstandardTruncationReason =>
  ZSTANDARD_TRUNCATION_REASON_SET.has(reason);

export type ZstandardFrameMode = "exact" | "prefix";

export interface ZstandardDecodeOptions {
  readonly maxOutputLength?: number;
  readonly windowLogMax?: number;
  readonly dictionary?: Uint8Array;
  readonly mode?: ZstandardFrameMode;
  readonly allowance?: ZstandardFrameAllowance;
}

export interface ZstandardFrameFailure {
  readonly ok: false;
  readonly reason: ZstandardFrameReason;
  readonly offset: number;
  readonly code?: string;
  readonly detail?: string;
  readonly setting?: "zstd.max_frames";
  readonly value?: number;
  readonly source?: ZstandardFrameSource;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly configuration?: ConfigurationError;
}

export interface ZstandardFrameSuccess {
  readonly ok: true;
  readonly bytes: Buffer;
  readonly consumedBytes: number;
  readonly frames: number;
  readonly inputExhausted: boolean;
  readonly frameAllowanceReached?: ZstandardFrameAllowance;
}

export type ZstandardFrameResult =
  | ZstandardFrameSuccess
  | ZstandardFrameFailure;

interface FrameSpan {
  readonly offset: number;
  readonly length: number;
  readonly kind: ZstandardFrameKind;
}

interface WalkSuccess {
  readonly consumed: number;
  readonly inputExhausted: boolean;
  readonly frameAllowanceReached?: ZstandardFrameAllowance;
}

const READS_PER_PAUSE = 64;
interface FrameWalkProgress {
  reads: number;
}
const needsFrameWalkPause = (progress: FrameWalkProgress): boolean =>
  ++progress.reads % READS_PER_PAUSE === 0;

const failure = (
  reason: ZstandardFrameReason,
  offset: number,
  code?: string,
  detail?: string,
): ZstandardFrameFailure => ({
  ok: false,
  reason,
  offset,
  ...(code === undefined ? {} : { code }),
  ...(detail === undefined ? {} : { detail }),
});

const workLimit = (
  allowance: ZstandardFrameAllowance,
  offset: number,
): ZstandardFrameFailure => ({
  ok: false,
  offset,
  ...zstandardWorkLimitFacts(allowance),
});

const unreadBytes = new Uint8Array(0);

function* frameAt(
  bytes: Uint8Array,
  offset: number,
  kind: ZstandardFrameKind,
  progress: FrameWalkProgress,
): Generator<void, FrameSpan | ZstandardFrameFailure> {
  let cursor = offset + ZSTANDARD_MAGIC_BYTES;
  const reads = zstandardFrameReads(kind, offset);
  let step = reads.next();
  while (!step.done) {
    if (needsFrameWalkPause(progress)) yield;
    const read = step.value;
    const end = cursor + read.length;
    if (end > bytes.length) return failure(read.eof, read.failureOffset);
    step = reads.next(read.inspect ? bytes.subarray(cursor, end) : unreadBytes);
    cursor = end;
  }
  if (step.value !== undefined)
    return failure("malformed", step.value.offset, step.value.code);
  return { offset, length: cursor - offset, kind };
}

function* walkFrames(
  bytes: Uint8Array,
  mode: ZstandardFrameMode,
  plan?: {
    readonly allowance: ZstandardFrameAllowance;
    readonly frames: FrameSpan[];
  },
): Generator<void, WalkSuccess | ZstandardFrameFailure> {
  const progress = { reads: 0 };
  let offset = 0;
  let inputExhausted = false;
  while (offset < bytes.length) {
    const status = zstandardFrameMagicStatus(bytes, offset);
    if (status === "incomplete" || status === "none") {
      if (offset === 0)
        return bytes.length < ZSTANDARD_MAGIC_BYTES
          ? failure("truncated_frame_header", offset)
          : failure("malformed", offset, "magic");
      if (mode === "exact") return failure("trailing_bytes", offset);
      inputExhausted = status === "incomplete";
      break;
    }
    if (plan !== undefined && plan.frames.length === plan.allowance.maxFrames)
      return workLimit(plan.allowance, offset);
    const next = yield* frameAt(bytes, offset, status, progress);
    if ("ok" in next) return next;
    plan?.frames.push(next);
    offset += next.length;
  }
  if (offset === 0) return failure("truncated_frame_header", 0);
  if (offset === bytes.length) inputExhausted = true;
  const frameAllowanceReached =
    inputExhausted &&
    plan !== undefined &&
    plan.frames.length === plan.allowance.maxFrames
      ? plan.allowance
      : undefined;
  return {
    consumed: offset,
    inputExhausted,
    ...(frameAllowanceReached === undefined ? {} : { frameAllowanceReached }),
  };
}

const decoderFailure = (
  cause: unknown,
  offset: number,
): ZstandardFrameFailure => {
  if (hostRangeErrorKind(cause) === "host-capacity")
    return failure("output_limit", offset);
  const code = reportedSystemCode(cause);
  const detail = cause instanceof Error ? cause.message : undefined;
  if (code === "ZSTD_error_dstSize_tooSmall" || code === "ERR_BUFFER_TOO_LARGE")
    return failure("output_limit", offset, code, detail);
  return failure("malformed", offset, code, detail);
};

type DecodedBytes = { readonly bytes: Buffer } | ZstandardFrameFailure;

const isFrameFailure = (value: DecodedBytes): value is ZstandardFrameFailure =>
  "reason" in value;

interface DecompressOptions {
  readonly maxOutputLength: number;
  readonly windowLogMax: number;
  readonly dictionary?: Uint8Array;
  readonly rejectTrailing: boolean;
}

let strictSequence: boolean | undefined;
const nodeDecodesStrictSequence = (): boolean => {
  if (strictSequence !== undefined) return strictSequence;
  const frame = zstdCompressSync(Buffer.from([0x61]));
  const pair = Buffer.concat([frame, frame]);
  let concatenated = false;
  try {
    concatenated = zstdDecompressSync(pair).length === 2;
  } catch {
    concatenated = false;
  }
  let strict = false;
  if (concatenated) {
    try {
      zstdDecompressSync(Buffer.concat([frame, Buffer.of(0)]), {
        rejectGarbageAfterEnd: true,
      });
    } catch {
      strict = true;
    }
  }
  strictSequence = strict;
  return strictSequence;
};

const unzstd = promisify(zstdDecompress);

const nodeDecompressionOptions = (
  options: DecompressOptions,
  rejectTrailing = options.rejectTrailing,
) => ({
  info: true as const,
  maxOutputLength: Math.max(1, options.maxOutputLength),
  ...(rejectTrailing ? { rejectGarbageAfterEnd: true } : {}),
  ...(options.dictionary === undefined
    ? {}
    : { dictionary: options.dictionary }),
  params: { [constants.ZSTD_d_windowLogMax]: options.windowLogMax },
});

const decompress = (
  input: Uint8Array,
  offset: number,
  options: DecompressOptions,
): DecodedBytes => {
  try {
    const result = nodeCodecResult(
      zstdDecompressSync(input, nodeDecompressionOptions(options)),
    );
    if (result.consumedBytes !== input.length)
      return failure("malformed", offset, "unconsumed_input");
    return { bytes: result.buffer };
  } catch (cause: unknown) {
    return decoderFailure(cause, offset);
  }
};

const decompressSequence = async (
  input: Uint8Array,
  offset: number,
  options: DecompressOptions,
): Promise<DecodedBytes> => {
  try {
    const result = nodeCodecResult(
      await unzstd(input, nodeDecompressionOptions(options, true)),
    );
    if (result.consumedBytes !== input.length)
      return failure("malformed", offset, "unconsumed_input");
    return { bytes: ownedZstandardBytes(result.buffer) };
  } catch (cause: unknown) {
    return decoderFailure(cause, offset);
  }
};

export const ownedZstandardBytes = (bytes: Buffer): Buffer => {
  if (bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength)
    return bytes;
  const owned = Buffer.allocUnsafe(bytes.byteLength);
  bytes.copy(owned);
  return owned;
};

const withinOutput = (
  decoded: DecodedBytes,
  remaining: number,
  offset: number,
): DecodedBytes =>
  !isFrameFailure(decoded) && decoded.bytes.length > remaining
    ? failure("output_limit", offset)
    : decoded;

const decodeDataFrame = (
  bytes: Uint8Array,
  frame: FrameSpan,
  total: number,
  options: DecompressOptions,
): DecodedBytes => {
  const remaining = options.maxOutputLength - total;
  const decoded = decompress(
    bytes.subarray(frame.offset, frame.offset + frame.length),
    frame.offset,
    { ...options, maxOutputLength: Math.max(1, remaining) },
  );
  const bounded = withinOutput(decoded, remaining, frame.offset);
  if (isFrameFailure(bounded)) return bounded;
  return { bytes: ownedZstandardBytes(bounded.bytes) };
};

interface PreparedDecode extends WalkSuccess {
  readonly frames: readonly FrameSpan[];
  readonly options: DecompressOptions;
}

const finishFrames = (
  chunks: readonly Buffer[],
  { consumed, frames, inputExhausted, frameAllowanceReached }: PreparedDecode,
): ZstandardFrameSuccess => {
  const only = chunks.length === 1 ? chunks[0] : undefined;
  return {
    ok: true,
    bytes:
      only !== undefined
        ? only
        : chunks.length === 0
          ? Buffer.alloc(0)
          : Buffer.concat(chunks),
    consumedBytes: consumed,
    frames: frames.length,
    inputExhausted,
    ...(frameAllowanceReached === undefined ? {} : { frameAllowanceReached }),
  };
};

const decodeFrames = (
  bytes: Uint8Array,
  prepared: PreparedDecode,
): ZstandardFrameSuccess | ZstandardFrameFailure => {
  const { consumed, frames, options } = prepared;
  if (options.rejectTrailing) {
    const decoded = decompress(bytes.subarray(0, consumed), 0, options);
    const bounded = withinOutput(decoded, options.maxOutputLength, 0);
    if (isFrameFailure(bounded)) return bounded;
    return finishFrames([ownedZstandardBytes(bounded.bytes)], prepared);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (const frame of frames) {
    if (frame.kind === "skippable") continue;
    const step = decodeDataFrame(bytes, frame, total, options);
    if (isFrameFailure(step)) return step;
    total += step.bytes.length;
    chunks.push(step.bytes);
  }
  return finishFrames(chunks, prepared);
};

function* prepareDecode(
  bytes: Uint8Array,
  options: ZstandardDecodeOptions,
): Generator<void, PreparedDecode | ZstandardFrameFailure> {
  const resolved =
    options.allowance === undefined
      ? currentZstandardFrameAllowance()
      : { ok: true as const, value: options.allowance };
  if (!resolved.ok)
    return {
      ok: false,
      reason: "invalid_allowance",
      offset: 0,
      configuration: resolved.error,
    };
  const mode = options.mode ?? "exact";
  const frames: FrameSpan[] = [];
  const walked = yield* walkFrames(bytes, mode, {
    allowance: resolved.value,
    frames,
  });
  if ("reason" in walked) return walked;
  return {
    ...walked,
    frames,
    options: {
      maxOutputLength: options.maxOutputLength ?? bufferConstants.MAX_LENGTH,
      windowLogMax: options.windowLogMax ?? ZSTANDARD_WINDOW_LOG_MAX,
      ...(options.dictionary === undefined
        ? {}
        : { dictionary: options.dictionary }),
      rejectTrailing: nodeDecodesStrictSequence(),
    },
  };
}

const finishSteps = <T>(steps: Generator<void, T>): T => {
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
};

export const zstandardDecodedLength = (
  bytes: Uint8Array,
  consumedBytes: number,
): Result<number, ZstandardFrameFailure> => {
  if (consumedBytes !== bytes.length) return ok(consumedBytes);
  const start = Math.max(0, bytes.length - ZSTANDARD_MAGIC_BYTES + 1);
  for (let offset = start; offset < bytes.length; offset += 1) {
    if (zstandardFrameMagicStatus(bytes, offset) !== "incomplete") continue;
    const walked = finishSteps(walkFrames(bytes, "prefix"));
    return "reason" in walked ? err(walked) : ok(walked.consumed);
  }
  return ok(consumedBytes);
};

export const decodeZstandardFrames = (
  bytes: Uint8Array,
  options: ZstandardDecodeOptions = {},
): ZstandardFrameResult => {
  const prepared = finishSteps(prepareDecode(bytes, options));
  if ("reason" in prepared) return prepared;
  return decodeFrames(bytes, prepared);
};

export type ZstandardFramePause = () => Promise<void>;

export const decodeZstandardFramesCooperative = async (
  bytes: Uint8Array,
  options: ZstandardDecodeOptions,
  pause: ZstandardFramePause,
): Promise<ZstandardFrameResult> => {
  const steps = prepareDecode(bytes, options);
  let next = steps.next();
  while (!next.done) {
    await pause();
    next = steps.next();
  }
  const prepared = next.value;
  if ("reason" in prepared) return prepared;
  if (prepared.options.rejectTrailing) {
    await pause();
    const decoded = await decompressSequence(
      bytes.subarray(0, prepared.consumed),
      0,
      prepared.options,
    );
    const bounded = withinOutput(decoded, prepared.options.maxOutputLength, 0);
    if (isFrameFailure(bounded)) return bounded;
    await pause();
    return finishFrames([bounded.bytes], prepared);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (const frame of prepared.frames) {
    if (frame.kind === "skippable") continue;
    await pause();
    const step = decodeDataFrame(bytes, frame, total, prepared.options);
    if (isFrameFailure(step)) return step;
    total += step.bytes.length;
    chunks.push(step.bytes);
  }
  await pause();
  return finishFrames(chunks, prepared);
};
