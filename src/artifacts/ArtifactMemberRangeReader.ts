/** Member-scoped range reads shared by nested annotation and standalone
 * directory annotation.
 *
 * Two implementations over one contract: directory members read bounded
 * windows directly through the admitted file handle; compressed members
 * replay `reader.open()` once and skip forward to the requested offset,
 * keeping only the requested window. Skipped or replayed decoding bytes are
 * charged to `expanded_bytes`, retained window bytes to `metadata_read_bytes`;
 * both allowances are reserved before a window is allocated, decoded or read,
 * and an exhausted budget fails as a structured `limit`, never as absence.
 * Out-of-bounds windows are caller errors and fail as a REA defect, never as
 * evidence about the member. Ownership stays with the caller: create, use,
 * and `close()` in one `try/finally`.
 */

import type { Readable } from "node:stream";

import {
  ArtifactReaderFailure,
  artifactFixedLimitFailure,
  artifactReaderLimitFailure,
  DirectoryArtifactReader,
  type ArtifactEntry,
  type ArtifactReader,
} from "../resources/index.js";
import { Budget } from "../domain/budget.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import type { ArtifactReaderLimitParameter } from "../domain/artifactReaderLimits.js";

/** Largest single window one `read` may keep. */
export const MAX_MEMBER_RANGE_WINDOW_BYTES = 64 * 1024 * 1024;

const METADATA_LIMIT_PARAMETER = "artifact_limits.nuitka.metadata_read_bytes";
const EXPANDED_LIMIT_PARAMETER = "artifact_limits.nuitka.expanded_bytes";

/** Identity snapshot for re-check around annotation. */
export type ArtifactMemberIdentity =
  | {
      readonly kind: "directory-file";
      readonly device: bigint;
      readonly inode: bigint;
      readonly size: bigint;
      readonly mode: bigint;
      readonly mtimeNs: bigint;
      readonly ctimeNs: bigint;
    }
  | {
      readonly kind: "member-stream";
      readonly consumedBytes: number;
      readonly declaredSize: number | null;
    };

export const sameArtifactMemberIdentity = (
  a: ArtifactMemberIdentity,
  b: ArtifactMemberIdentity,
): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "directory-file" && b.kind === "directory-file")
    return (
      a.device === b.device &&
      a.inode === b.inode &&
      a.size === b.size &&
      a.mode === b.mode &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs
    );
  if (a.kind === "member-stream" && b.kind === "member-stream")
    return (
      a.consumedBytes === b.consumedBytes && a.declaredSize === b.declaredSize
    );
  return false;
};

export type ArtifactResourceReleaseAttempt =
  | { readonly kind: "released" }
  | {
      readonly kind: "failed";
      readonly resource: string;
      readonly cause: unknown;
    };

export interface MemberRangeBudgets {
  /** Directory window bytes and retained replay window bytes. */
  readonly metadataReadBytes: Budget;
  /** Replay decoding bytes, including skipped ones (compressed members). */
  readonly expandedBytes: Budget;
}

/** Bounded range reads over one already-inventoried member. */
export interface ArtifactMemberRangeReader {
  /** Declared member length; directory members report their file size. */
  readonly length: number;
  /** Read `[offset, offset+length)`; a window outside the member is a caller defect. */
  read(
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  /** Current identity snapshot for caller-side re-check around annotation. */
  identity(): Promise<ArtifactMemberIdentity>;
  /** Release replay buffers/handles; a failure names the retained resource. */
  close(): Promise<ArtifactResourceReleaseAttempt>;
}

/** Callers bound their windows against the member before reading; a window
 * outside it is a caller defect, never a fact about the member. */
const validateWindow = (
  memberLength: number,
  offset: number,
  length: number,
): void => {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length <= 0
  )
    throw invariantViolation(
      `Member range read needs a nonnegative safe-integer offset and a positive length, got offset ${String(offset)} length ${String(length)}`,
    );
  if (length > MAX_MEMBER_RANGE_WINDOW_BYTES)
    // A release-fixed retention bound, not a caller budget: the annotation
    // keeps at most one window per member in memory.
    throw artifactFixedLimitFailure(
      {
        name: "The member annotation window",
        kind: "input",
        limit: MAX_MEMBER_RANGE_WINDOW_BYTES,
        unit: "bytes",
      },
      `A member range read needs at most the ${String(MAX_MEMBER_RANGE_WINDOW_BYTES)}-byte annotation window, got ${String(length)} bytes`,
    );
  if (offset > memberLength - length)
    throw invariantViolation(
      `Member range read [${String(offset)}, ${String(offset + length)}) leaves the declared member length ${String(memberLength)}`,
    );
};

const chargeBudget = (
  budget: Budget,
  parameter: ArtifactReaderLimitParameter,
  amount: number,
): void => {
  budget.charge(amount, () =>
    artifactReaderLimitFailure(parameter, budget.maximum, "bytes", amount),
  );
};

/** Directory members read through the reader's admitted-handle inspection,
 * which re-checks the captured file identity around every positional read. */
export const openDirectoryMemberRangeReader = (
  entry: ArtifactEntry,
  reader: Pick<DirectoryArtifactReader, "inspectFile">,
  budgets: MemberRangeBudgets,
): ArtifactMemberRangeReader => {
  const source = entry.sourceIdentity;
  if (source === undefined)
    throw new ArtifactReaderFailure(
      "integrity",
      `Directory member has no captured file state and cannot be range-read: ${entry.path}`,
      { integrityCheck: "entry-metadata" },
    );
  if (entry.declaredSize === null)
    throw invariantViolation(
      `Directory member has no declared size and cannot be range-read: ${entry.path}`,
    );
  const declaredSize = entry.declaredSize;
  const identity: ArtifactMemberIdentity = {
    kind: "directory-file",
    device: source.device,
    inode: source.inode,
    size: source.size,
    mode: source.mode,
    mtimeNs: source.mtimeNs,
    ctimeNs: source.ctimeNs,
  };
  return {
    length: declaredSize,
    read: async (offset, length, signal) => {
      validateWindow(declaredSize, offset, length);
      // The window's bytes are reserved before the window is allocated or
      // read, so a request larger than the remaining allowance is refused
      // without the work. A read that fails, or comes up short, gives the
      // unused bytes back.
      chargeBudget(budgets.metadataReadBytes, METADATA_LIMIT_PARAMETER, length);
      let window: Buffer;
      try {
        window = await reader.inspectFile(
          entry,
          async (file) => {
            const buffer = Buffer.allocUnsafe(length);
            const read = await file.read(buffer, 0, length, offset);
            return buffer.subarray(0, read.bytesRead);
          },
          signal,
        );
      } catch (error) {
        budgets.metadataReadBytes.refund(length);
        throw error;
      }
      if (window.length < length)
        budgets.metadataReadBytes.refund(length - window.length);
      return window;
    },
    identity: async () => identity,
    close: async () => ({ kind: "released" }),
  };
};

const STREAM_RESOURCE_PREFIX = "nuitka member replay stream ";

/** Compressed members replay `reader.open()` once and only move forward:
 * bytes before the requested window are decoded and skipped, charged to
 * `expanded_bytes`; the retained window is additionally charged to
 * `metadata_read_bytes`. A window before the consumed position cannot be
 * served without a second replay and is a caller defect. */
export const openMemberStreamRangeReader = (
  entry: ArtifactEntry,
  reader: Pick<ArtifactReader, "open">,
  budgets: MemberRangeBudgets & { readonly expandedBytes: Budget },
): ArtifactMemberRangeReader => {
  const declaredSize = entry.declaredSize;
  if (declaredSize === null)
    throw invariantViolation(
      `Member has no declared size and cannot be range-read: ${entry.path}`,
    );
  let stream: Readable | undefined;
  let iterator: AsyncIterator<Buffer> | undefined;
  // Only the current stream chunk is retained, so memory stays bounded by one
  // chunk even though windows can start mid-chunk.
  let pending: Buffer | undefined;
  let consumedInPending = 0;
  let consumed = 0;
  let closed = false;

  const openStream = async (signal?: AbortSignal): Promise<void> => {
    stream = await reader.open(entry, signal);
    iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  };

  const nextChunk = async (signal?: AbortSignal): Promise<Buffer> => {
    if (signal?.aborted === true)
      throw new ArtifactReaderFailure("cancelled", "Member replay cancelled", {
        cause: signal.reason,
      });
    if (pending !== undefined && consumedInPending < pending.length) {
      const chunk = pending.subarray(consumedInPending);
      consumedInPending = pending.length;
      return chunk;
    }
    const result = await iterator?.next();
    // The window was bounded by the inventoried declared size, so a stream
    // that ends inside it contradicts that size.
    if (result === undefined || result.done === true)
      throw new ArtifactReaderFailure(
        "integrity",
        `Member stream ended at consumed byte ${String(consumed)} before the requested range: ${entry.path}`,
        { integrityCheck: "declared-size" },
      );
    pending = result.value;
    consumedInPending = 0;
    const chunk = pending;
    consumedInPending = pending.length;
    return chunk;
  };

  const take = (chunk: Buffer, count: number): Buffer => {
    const slice = chunk.subarray(0, Math.min(chunk.length, count));
    if (slice.length < chunk.length) {
      pending = chunk;
      consumedInPending = slice.length;
    } else {
      pending = undefined;
      consumedInPending = 0;
    }
    return slice;
  };

  const skip = async (count: number, signal?: AbortSignal): Promise<void> => {
    if (count === 0) return;
    chargeBudget(budgets.expandedBytes, EXPANDED_LIMIT_PARAMETER, count);
    let remaining = count;
    while (remaining > 0) {
      const chunk = await nextChunk(signal);
      const sliced = take(chunk, remaining);
      consumed += sliced.length;
      remaining -= sliced.length;
    }
  };

  return {
    length: declaredSize,
    read: async (offset, length, signal) => {
      if (closed)
        throw new ArtifactReaderFailure(
          "unavailable",
          `Member range reader is closed: ${entry.path}`,
        );
      validateWindow(declaredSize, offset, length);
      if (offset < consumed)
        throw invariantViolation(
          `Member replay already consumed byte ${String(consumed)}; a window starting at ${String(offset)} would need a second replay: ${entry.path}`,
        );
      if (stream === undefined) await openStream(signal);
      if (offset > consumed) await skip(offset - consumed, signal);
      const parts: Buffer[] = [];
      let kept = 0;
      // Both allowances are reserved before a byte is decoded for the window.
      chargeBudget(budgets.expandedBytes, EXPANDED_LIMIT_PARAMETER, length);
      chargeBudget(budgets.metadataReadBytes, METADATA_LIMIT_PARAMETER, length);
      while (kept < length) {
        const chunk = await nextChunk(signal);
        const sliced = take(chunk, length - kept);
        parts.push(sliced);
        kept += sliced.length;
        consumed += sliced.length;
      }
      return Uint8Array.from(Buffer.concat(parts));
    },
    identity: async () => ({
      kind: "member-stream",
      consumedBytes: consumed,
      declaredSize,
    }),
    close: async () => {
      if (closed) return { kind: "released" };
      closed = true;
      const resource = `${STREAM_RESOURCE_PREFIX}${entry.path}`;
      const current = stream;
      if (current === undefined) return { kind: "released" };
      iterator = undefined;
      pending = undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          if (current.destroyed) return resolve();
          current.once("close", resolve);
          current.once("error", reject);
          current.destroy();
        });
        return { kind: "released" };
      } catch (cause: unknown) {
        return { kind: "failed", resource, cause };
      }
    },
  };
};
