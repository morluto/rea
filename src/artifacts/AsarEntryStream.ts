import { isAborted } from "../domain/analysisErrorCore.js";
import { addAbortListener } from "node:events";
import type { FileHandle } from "node:fs/promises";
import type { FileHandleChunkStream } from "../filesystem/readFileHandleChunks.js";
import { Readable } from "node:stream";

import { ArtifactReaderFailure } from "../resources/index.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import { asarCancellationFailure, asarFailure } from "./AsarFailure.js";

const ASAR_READ_CHUNK_BYTES = 256 * 1024;

export const readValidatedAsarRange = (
  handle: Pick<FileHandle, "read">,
  start: number,
  expectedBytes: number,
  entryPath: string,
  archivePath: string,
  signal?: AbortSignal,
): Readable => {
  let position = start;
  let remaining = expectedBytes;
  let readState: "idle" | "pending" | "failed" = "idle";
  let reading = false;
  let ended = false;
  const output = new Readable({
    read() {
      if (reading || ended || output.destroyed) return;
      reading = true;
      void pump().finally(() => {
        reading = false;
      });
    },
  });
  const fail = (cause: unknown): void => {
    ended = true;
    output.destroy(asarFailure(archivePath, `read ${entryPath}`, cause));
  };
  const cancelIfAborted = (): boolean => {
    if (!isAborted(signal)) return false;
    fail(asarCancellationFailure(signal.reason));
    return true;
  };
  const pump = async (): Promise<void> => {
    while (remaining > 0 && !ended && !output.destroyed) {
      if (cancelIfAborted()) return;
      const length = Math.min(ASAR_READ_CHUNK_BYTES, remaining);
      const buffer = Buffer.allocUnsafe(length);
      readState = "pending";
      let bytesRead: number;
      try {
        ({ bytesRead } = await handle.read(buffer, 0, length, position));
        readState = "idle";
      } catch (cause: unknown) {
        readState = "failed";
        if (output.destroyed) return;
        fail(cause);
        return;
      }
      if (output.destroyed) return;
      if (bytesRead <= 0 || bytesRead > length) {
        fail(
          new ArtifactReaderFailure(
            "integrity",
            `ASAR entry size disagrees with its header: ${entryPath}`,
            { integrityCheck: "declared-size" },
          ),
        );
        return;
      }
      position += bytesRead;
      remaining -= bytesRead;
      const chunk =
        bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      if (cancelIfAborted()) return;
      const wantMore = output.push(chunk);
      if (output.destroyed || cancelIfAborted()) return;
      if (remaining === 0) {
        ended = true;
        output.push(null);
        return;
      }
      if (!wantMore) break;
    }
  };
  output.on("error", () => undefined);
  const onAbort = (): void => {
    if (readState === "idle" && !output.destroyed && !output.readableEnded) {
      ended = true;
      output.destroy(asarCancellationFailure(signal!.reason));
    }
  };
  const subscription = signal && addAbortListener(signal, onAbort);
  output.once("close", () => {
    ended = true;
    subscription?.[Symbol.dispose]();
  });
  if (isAborted(signal)) onAbort();
  return output;
};

export const readValidatedAsarEntry = (
  source: FileHandleChunkStream,
  expectedBytes: number | undefined,
  entryPath: string,
  archivePath: string,
  signal?: AbortSignal,
): Readable => {
  const expectedExtent =
    expectedBytes === undefined ? undefined : BigInt(expectedBytes);
  const completionFailure = (): ArtifactReaderFailure | undefined => {
    const coverage = source.readCoverage();
    if (coverage.kind !== "complete")
      return new ArtifactReaderFailure(
        "integrity",
        `ASAR entry read coverage is incomplete: ${entryPath}`,
        { integrityCheck: "read-coverage" },
      );
    if (expectedExtent !== undefined && coverage.bytes !== expectedExtent)
      return new ArtifactReaderFailure(
        "integrity",
        `ASAR entry size disagrees with its header: ${entryPath}`,
        { integrityCheck: "declared-size" },
      );
    if (isAborted(signal)) return asarCancellationFailure(signal.reason);
    return undefined;
  };
  const output = Readable.from(
    (async function* () {
      const iterator = source[Symbol.asyncIterator]();
      try {
        while (true) {
          const next = await iterator.next();
          if (next.done) break;
          const chunk: unknown = next.value;
          if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array))
            throw invariantViolation(
              `ASAR entry did not return bytes: ${entryPath}`,
            );
          const coverage = source.readCoverage();
          if (expectedExtent !== undefined && coverage.bytes > expectedExtent)
            throw new ArtifactReaderFailure(
              "integrity",
              `ASAR entry exceeded its declared size: ${entryPath}`,
              { integrityCheck: "declared-size" },
            );
          if (coverage.kind === "complete" && isAborted(signal)) {
            const failure = completionFailure();
            if (failure !== undefined) throw failure;
          }
          yield chunk;
        }
        const failure = completionFailure();
        if (failure !== undefined) throw failure;
      } catch (cause: unknown) {
        throw asarFailure(archivePath, `read ${entryPath}`, cause);
      } finally {
        try {
          await iterator.return?.();
        } catch {
          // Preserve the read failure; source destruction below owns cleanup.
        }
        if (!source.destroyed) source.destroy();
      }
    })(),
  );
  output.on("error", () => undefined);
  const onSourceError = (cause: unknown): void => {
    const completedCancellation =
      cause instanceof ArtifactReaderFailure &&
      cause.reason === "cancelled" &&
      source.readCoverage().kind === "complete"
        ? completionFailure()
        : undefined;
    output.destroy(
      completedCancellation ??
        asarFailure(archivePath, `read ${entryPath}`, cause),
    );
  };
  source.on("error", onSourceError);
  source.once("close", () => source.removeListener("error", onSourceError));
  const onAbort = (): void => {
    if (
      source.readCoverage().kind === "complete" &&
      !output.destroyed &&
      (source.errored === null ||
        (source.errored instanceof ArtifactReaderFailure &&
          source.errored.reason === "cancelled"))
    ) {
      const failure = completionFailure();
      if (failure !== undefined) output.destroy(failure);
    }
  };
  const subscription = signal && addAbortListener(signal, onAbort);
  output.once("close", () => {
    subscription?.[Symbol.dispose]();
    if (!source.destroyed) source.destroy();
  });
  if (isAborted(signal)) onAbort();
  return output;
};
