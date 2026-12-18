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

export const MAX_MEMBER_RANGE_WINDOW_BYTES = 64 * 1024 * 1024;

const METADATA_LIMIT_PARAMETER = "artifact_limits.nuitka.metadata_read_bytes";
const EXPANDED_LIMIT_PARAMETER = "artifact_limits.nuitka.expanded_bytes";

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
  readonly metadataReadBytes: Budget;
  readonly expandedBytes: Budget;
  readonly memberBytes: number;
}

export interface ArtifactMemberRangeReader {
  readonly length: number;
  read(
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  identity(): Promise<ArtifactMemberIdentity>;
  close(): Promise<ArtifactResourceReleaseAttempt>;
}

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
