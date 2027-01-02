import { safeParseUtf8Json } from "../domain/safeJson.js";
import { createHash } from "node:crypto";
import { createWriteStream, type Stats } from "node:fs";
import { chmod, lstat, opendir, readlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  isAborted,
  AnalysisAccessDeniedError,
  AnalysisResourceConstraintError,
  AnalysisInputError,
  AnalysisOutputError,
} from "../domain/analysisErrorCore.js";
import type { FirmwareRequest } from "../domain/firmware/firmwareAnalysis.js";
import { firmwareStagingBudgetLimit } from "../domain/firmware/firmwareAnalysis.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { readLinuxResourceLimits } from "../process/LinuxResourceLimits.js";
import { readBoundedFileBytes } from "../process/BoundedFileBytes.js";
import { inheritedFileSizeRecovery } from "./FirmwareFileSizeCap.js";
import { FIRMWARE_LIMITS } from "./FirmwareRelease.js";
import {
  firmwareLimitRecovery,
  firmwareSignalInterruption,
} from "./FirmwareFailures.js";
import type { FirmwareDeadline } from "./FirmwareDeadline.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import {
  type SafeOutputTree,
  readArtifactFileChunks,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  withArtifactRegularFile,
  assertArtifactReadActive,
  mapArtifactFileFailure,
  artifactSelectedPathErrno,
} from "../resources/index.js";
import { decodeDirectoryEntryName } from "../filesystem/decodeDirectoryEntryName.js";
import { NonRegularFileReadError } from "../filesystem/RegularFile.js";
import { observedSymlinkTarget } from "../domain/symlinkTarget.js";

const ignoreMissingStagedEntry = (cause: unknown): undefined => {
  if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
    return undefined;
  throw cause;
};

export const lstatStagedEntry = (path: string | Buffer) =>
  lstat(path).catch(ignoreMissingStagedEntry);

export const openStagedDirectory = (path: string | Buffer) =>
  opendir(path, { encoding: "buffer" as BufferEncoding }).catch(
    ignoreMissingStagedEntry,
  );

export interface FirmwareEntry {
  readonly relativePath: string;
  readonly path: string;
  readonly size: number;
  readonly kind: "file" | "symlink" | "special";
  readonly linkTarget: string | null;
  readonly linkTargetHex?: string;
}

export const throwIfFirmwareInventoryCancelled = (
  signal: AbortSignal | undefined,
  operation: string,
  deadline: FirmwareDeadline | undefined,
): void => {
  if (isAborted(signal))
    throw firmwareSignalInterruption(operation, signal, deadline);
};

export class FirmwareFileAccess {
  readonly resources = new ArtifactResourceScope();

  retryCleanup(): Promise<void> {
    return this.resources.retryCleanup();
  }

  close(): Promise<void> {
    return this.resources.close();
  }

  async fileSizeCeiling(signal?: AbortSignal): Promise<number> {
    const read = async () => {
      assertArtifactReadActive(signal);
      const limits = await readLinuxResourceLimits(
        {
          address_space_bytes: FIRMWARE_LIMITS.addressSpaceBytes,
          cpu_seconds: FIRMWARE_LIMITS.cpuSeconds,
          file_bytes: Number.MAX_SAFE_INTEGER,
        },
        this.resources,
      );
      assertArtifactReadActive(signal);
      return limits.file_bytes;
    };
    return this.resources.run(read, signal);
  }

  hash(path: string, signal?: AbortSignal): Promise<string> {
    return this.resources.run(() => this.#hash(path, signal), signal);
  }

  async #hash(path: string, signal?: AbortSignal): Promise<string> {
    return withArtifactRegularFile(
      path,
      this.resources,
      signal,
      async ({ handle }) => {
        const hash = createHash("sha256");
        for await (const chunk of readArtifactFileChunks(handle, { signal })) {
          assertArtifactReadActive(signal);
          hash.update(chunk);
        }
        assertArtifactReadActive(signal);
        return hash.digest("hex");
      },
    );
  }

  snapshot(request: FirmwareRequest, root: string, signal: AbortSignal) {
    const read = () => this.#snapshot(request, root, signal);
    return this.resources.run(read, signal);
  }

  async #snapshot(request: FirmwareRequest, root: string, signal: AbortSignal) {
    const sourcePath = absoluteCallerPath(request.input.path);
    let sourceAdmitted = false;
    const fullPath = join(root, "firmware.bin");
    const copied = await withArtifactRegularFile(
      sourcePath,
      this.resources,
      signal,
      async ({ handle, initial: stat }) => {
        sourceAdmitted = true;
        if (stat.size === 0 || stat.size > FIRMWARE_LIMITS.inputBytes)
          throw firmwareInputFailure(request.operation);
        const hash = createHash("sha256");
        let size = 0;
        const meter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length;
            if (size > FIRMWARE_LIMITS.inputBytes) {
              callback(firmwareInputFailure(request.operation));
              return;
            }
            hash.update(chunk);
            callback(null, chunk);
          },
        });
        await pipeline(
          readArtifactFileChunks(handle, { signal }),
          meter,
          createWriteStream(fullPath, { flags: "wx", mode: 0o600 }),
        );
        return { size, sha256: hash.digest("hex") };
      },
      "follow",
    ).catch((cause: unknown) => {
      throw sourceAdmitted
        ? cause
        : firmwareSourceAdmissionFailure(request.operation, sourcePath, cause);
    });
    const { size, sha256 } = copied;
    await chmod(fullPath, 0o400);
    const selected =
      request.operation === "extract_firmware"
        ? request.input.range
        : undefined;
    const offset = selected?.offset ?? 0;
    const length = selected?.length ?? size;
    if (length === 0 || offset > size || length > size - offset)
      throw new AnalysisInputError(request.operation, undefined, [
        {
          path: ["range"],
          reason: "out_of_range",
          message: `Selected range must be within the ${size}-byte firmware file`,
        },
      ]);
    let inputPath = fullPath;
    let selectionSha256 = sha256;
    if (selected !== undefined) {
      inputPath = join(root, "selected.bin");
      selectionSha256 = await withArtifactRegularFile(
        fullPath,
        this.resources,
        signal,
        async ({ handle }) => {
          const selectionHash = createHash("sha256");
          const hasher = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              selectionHash.update(chunk);
              callback(null, chunk);
            },
          });
          await pipeline(
            readArtifactFileChunks(handle, {
              start: offset,
              end: offset + length - 1,
              signal,
            }),
            hasher,
            createWriteStream(inputPath, { flags: "wx", mode: 0o600 }),
          );
          return selectionHash.digest("hex");
        },
      );
      await chmod(inputPath, 0o400);
    }
    return {
      subject: { path: sourcePath, sha256, format: "file" as const },
      size,
      inputPath,
      selection: {
        offset,
        length,
        sha256: selectionSha256,
      },
    };
  }

  publish(
    entry: FirmwareEntry,
    sha256: string | null | undefined,
    tree: SafeOutputTree,
    signal: AbortSignal,
  ) {
    const read = () =>
      withArtifactRegularFile(
        entry.path,
        this.resources,
        signal,
        ({ handle }) =>
          tree.write(
            entry.relativePath,
            Readable.from(
              (async function* () {
                assertArtifactReadActive(signal);
                yield* readArtifactFileChunks(handle, { signal });
              })(),
            ),
            {
              bytes: entry.size,
              ...(sha256 === undefined || sha256 === null ? {} : { sha256 }),
            },
            signal,
          ),
      );
    return this.resources.run(read, signal);
  }

  async report(
    path: string,
    operation: string,
    signal?: AbortSignal,
    reportBytes: number = FIRMWARE_LIMITS.reportBytes,
  ): Promise<unknown> {
    const read = () =>
      withArtifactRegularFile(
        path,
        this.resources,
        signal,
        async ({ handle, initial }) => {
          const bytes =
            initial.size > reportBytes
              ? undefined
              : await readBoundedFileBytes(handle, reportBytes, {
                  signal,
                  expectedSize: initial.size,
                  cancellationFailure: (reason) =>
                    new ArtifactReaderFailure(
                      "cancelled",
                      "Artifact read cancelled",
                      { cause: reason },
                    ),
                });
          if (bytes === undefined)
            throw firmwareReportFailure(
              operation,
              "oversized",
              `Report exceeded ${String(reportBytes)} bytes`,
            );
          assertArtifactReadActive(signal);
          if (bytes.length === 0)
            throw firmwareReportFailure(operation, "empty", "Report is empty");
          try {
            const decoded = safeParseUtf8Json(bytes);
            if (!decoded.ok) throw decoded.cause;
            return decoded.value;
          } catch (cause: unknown) {
            throw firmwareReportFailure(
              operation,
              "invalid_json",
              "Tool report is not valid complete JSON",
              cause,
            );
          }
        },
      ).catch((cause: unknown) => {
        throw mapArtifactFileFailure(cause, (primary) =>
          primary instanceof NonRegularFileReadError
            ? firmwareReportFailure(
                operation,
                "not_regular_file",
                "Report is not a regular file",
                primary,
              )
            : primary instanceof Error &&
                "code" in primary &&
                primary.code === "ENOENT"
              ? firmwareReportFailure(
                  operation,
                  "missing",
                  "Report was not created",
                  primary,
                )
              : primary,
        );
      });
    return this.resources.run(read, signal);
  }
}

type FirmwareReportState =
  | "missing"
  | "empty"
  | "oversized"
  | "invalid_json"
  | "not_regular_file";

const firmwareReportFailure = (
  operation: string,
  state: FirmwareReportState,
  reason: string,
  cause?: unknown,
) =>
  new AnalysisOutputError(operation, reason, {
    cause,
    diagnostics: { report_state: state },
  });

const firmwareSourceAdmissionFailure = (
  operation: string,
  path: string,
  cause: unknown,
): unknown =>
  mapArtifactFileFailure(cause, (primary) => {
    if (primary instanceof NonRegularFileReadError)
      return firmwareInputFailure(operation, primary);
    if (
      primary instanceof Error &&
      "code" in primary &&
      (primary.code === "EACCES" || primary.code === "EPERM")
    )
      return new AnalysisAccessDeniedError(operation, path, primary.code, {
        cause: primary,
      });
    if (artifactSelectedPathErrno(primary) !== undefined)
      return new AnalysisInputError(operation, { cause: primary }, [
        {
          path: ["path"],
          reason: "invalid_value",
          message: "Firmware source must resolve to an accessible regular file",
        },
      ]);
    return primary;
  });

const firmwareInputFailure = (operation: string, cause?: unknown) => {
  const message = `Firmware must be a nonempty regular file no larger than ${String(FIRMWARE_LIMITS.inputBytes)} bytes. Select a stable copy within this allowance. ${firmwareLimitRecovery(`The firmware input allowance is ${String(FIRMWARE_LIMITS.inputBytes)} bytes`)}`;
  return new AnalysisInputError(operation, { cause, userMessage: message }, [
    {
      path: ["path"],
      reason: "out_of_range",
      message,
    },
  ]);
};

export const inventoryFirmwareOutput = async (
  root: string,
  maxBytes: number,
  maxEntries: number,
  fileSizeBytes: number,
  operation: string,
  signal?: AbortSignal,
  deadline?: FirmwareDeadline,
): Promise<FirmwareEntry[]> => {
  const entries: FirmwareEntry[] = [];
  const pending = [root];
  let bytes = 0;
  let count = 0;
  while (pending.length > 0) {
    throwIfFirmwareInventoryCancelled(signal, operation, deadline);
    const directory = pending.pop();
    if (directory === undefined) break;
    const directoryStat = await lstatStagedEntry(directory);
    if (
      directoryStat === undefined ||
      !directoryStat.isDirectory() ||
      directoryStat.isSymbolicLink()
    )
      continue;
    const handle = await openStagedDirectory(directory);
    if (handle === undefined) continue;
    const names: string[] = [];
    for await (const entry of handle) {
      throwIfFirmwareInventoryCancelled(signal, operation, deadline);
      count++;
      if (count > maxEntries)
        throw firmwareStagingLimit(operation, "max_output_files", maxEntries);
      const decoded = decodeDirectoryEntryName(entry.name);
      if (decoded.kind === "unrepresentable")
        throw new AnalysisOutputError(
          operation,
          "Extracted filename cannot be represented losslessly as UTF-8",
          {
            diagnostics: {
              directory: relative(root, directory),
              raw_name_hex: decoded.rawHex,
            },
          },
        );
      names.push(decoded.name);
    }
    const sortedNames = names.sort();
    const inspected = new Array<
      | {
          readonly path: string;
          readonly stat: Stats;
          readonly linkTarget:
            | ReturnType<typeof observedSymlinkTarget>
            | undefined;
        }
      | undefined
    >(sortedNames.length);
    let cursor = 0;
    let firstFailure: unknown;
    const inspectWorker = async (): Promise<void> => {
      while (firstFailure === undefined) {
        const index = cursor++;
        const name = sortedNames[index];
        if (name === undefined) return;
        try {
          throwIfFirmwareInventoryCancelled(signal, operation, deadline);
          const path = join(directory, name);
          const stat = await lstatStagedEntry(path);
          if (stat === undefined) continue;
          const linkTarget = stat.isSymbolicLink()
            ? observedSymlinkTarget(
                await readlink(path, { encoding: "buffer" }),
              )
            : undefined;
          inspected[index] = { path, stat, linkTarget };
        } catch (cause: unknown) {
          firstFailure ??= cause;
          return;
        }
      }
    };
    const workerCount = Math.min(16, sortedNames.length);
    await Promise.allSettled(
      Array.from({ length: workerCount }, () => inspectWorker()),
    );
    if (firstFailure !== undefined) throw firstFailure;

    for (const item of inspected) {
      if (item === undefined) continue;
      const { path, stat, linkTarget } = item;
      if (stat.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (stat.isFile()) bytes += stat.size;
      if (bytes > maxBytes)
        throw firmwareStagingLimit(operation, "max_output_bytes", maxBytes);
      if (stat.isFile() && stat.size >= fileSizeBytes)
        throw firmwareFileSizeLimitReached(operation, fileSizeBytes);
      entries.push({
        path,
        relativePath: relative(root, path).split(sep).join("/"),
        size: stat.size,
        kind: stat.isSymbolicLink()
          ? "symlink"
          : stat.isFile()
            ? "file"
            : "special",
        linkTarget: linkTarget?.text ?? null,
        ...(linkTarget === undefined ? {} : { linkTargetHex: linkTarget.hex }),
      });
    }
  }
  return entries.sort((a, b) =>
    compareUnicodeCodePoints(a.relativePath, b.relativePath),
  );
};

export const firmwareStagingLimit = (
  operation: string,
  field: "max_output_files" | "max_output_bytes",
  maximum: number,
) =>
  new AnalysisResourceConstraintError(
    operation,
    "capacity",
    `Firmware staging exceeded ${field} (${maximum})`,
    { [field]: maximum },
    {
      retryable: false,
      limit: firmwareStagingBudgetLimit(field, maximum),
    },
  );

export const firmwareFileSizeLimitReached = (
  operation: string,
  fileSizeBytes: number,
) =>
  new AnalysisResourceConstraintError(
    operation,
    "file-size",
    `A staged firmware file reached the ${String(fileSizeBytes)}-byte per-file limit and may be truncated`,
    { file_size_bytes: fileSizeBytes },
    {
      retryable: false,
      measuredExhaustion: true,
      remediationAction: `${inheritedFileSizeRecovery(fileSizeBytes)} REA could not keep one byte of headroom above max_output_bytes and the report and diagnostic allowances, so a staged file that reaches the limit cannot be told apart from one the kernel cut short. analysis_timeout_ms does not raise it, and repeating the unchanged request fails the same way.`,
    },
  );

export const firmwareLogicalPath = (
  path: string,
  inputPath: string,
  outputRoot: string,
): string => {
  if (path === inputPath) return "$input";
  const rel = relative(outputRoot, path);
  if (
    !isAbsolute(path) ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  )
    throw new AnalysisOutputError(
      "extract_firmware",
      `Provider reported a path outside its owned output: ${path}`,
    );
  return rel === "" ? "$output" : `$output/${rel.split(sep).join("/")}`;
};
