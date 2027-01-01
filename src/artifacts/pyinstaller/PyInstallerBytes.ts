import type { FileHandle } from "node:fs/promises";
import { err, ok, type Result } from "../../domain/result.js";
import { ArtifactReaderFailure, abortIfNeeded } from "../../resources/index.js";
import {
  pyInstallerFailure,
  type PyInstallerFailure,
} from "./PyInstallerFailure.js";

export const readPyInstallerBytes = async (
  handle: Pick<FileHandle, "read">,
  input: {
    readonly position: number;
    readonly length: number;
    readonly label: string;
    readonly signal?: AbortSignal | undefined;
    readonly measuredEnd?: number;
  },
): Promise<Result<Buffer, PyInstallerFailure>> => {
  abortIfNeeded(input.signal);
  if (
    !Number.isSafeInteger(input.position) ||
    !Number.isSafeInteger(input.length) ||
    input.position < 0 ||
    input.length < 0 ||
    !Number.isSafeInteger(input.position + input.length)
  )
    return err(
      pyInstallerFailure(
        "malformed",
        `${input.label} has an invalid source range`,
      ),
    );
  const bytes = Buffer.alloc(input.length);
  let offset = 0;
  while (offset < bytes.length) {
    abortIfNeeded(input.signal);
    let count: number;
    try {
      const read = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        input.position + offset,
      );
      count = read.bytesRead;
    } catch (cause: unknown) {
      throw new ArtifactReaderFailure(
        "io",
        `${input.label} could not be read`,
        { cause },
      );
    }
    abortIfNeeded(input.signal);
    if (count === 0) {
      if (
        input.measuredEnd !== undefined &&
        input.position + input.length <= input.measuredEnd
      )
        throw new ArtifactReaderFailure(
          "integrity",
          `${input.label} ended before the measured file size`,
          { integrityCheck: "read-coverage" },
        );
      return err({
        reason: "truncated",
        message: `${input.label} is truncated`,
        site: {
          field: input.label,
          availableBytes: offset,
          requiredBytes: input.length,
        },
      });
    }
    offset += count;
  }
  return ok(bytes);
};
