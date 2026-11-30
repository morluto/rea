import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import type { GhidraInstallationFileOptions } from "./GhidraInstallationProperties.js";
import { err, ok, type Result } from "../domain/result.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { withArtifactRegularFile } from "../resources/index.js";
import { readStableFilePrefix } from "../filesystem/readStableFileBytes.js";
import { ghidraFileDialect } from "./GhidraFileArtifacts.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

/** A bounded executable-header probe: a small prefix plus the whole file size. */
export interface GhidraExecutableHeaderProbe {
  /** A bounded prefix; a larger or unreadable header remains unknown. */
  readonly bytes: Buffer;
  /** Whole-file size, since header commitments are checked against it, not the prefix. */
  readonly size: number;
}

/** Only this prefix is examined; the remainder is never retained or read. */
const GHIDRA_EXECUTABLE_HEADER_BYTES = 4096;

/** Retain complete prefix observations independently of final descriptor cleanup. */
export const readGhidraExecutableHeader = async (
  path: string,
  options: GhidraInstallationFileOptions,
): Promise<Result<GhidraExecutableHeaderProbe, AnalysisError>> => {
  let completedHeader: GhidraExecutableHeaderProbe | undefined;
  try {
    return ok(
      await options.resourceOwner.run(() =>
        withArtifactRegularFile(
          path,
          {
            retain: (resource) =>
              options.resourceOwner.retain(
                { close: () => resource.lease.release() },
                resource.resource,
              ),
          },
          options.signal,
          async ({ handle: file }) => {
            const observed = await readStableFilePrefix(
              file,
              path,
              GHIDRA_EXECUTABLE_HEADER_BYTES,
              {
                symlinks: "follow",
                ...(options.signal === undefined
                  ? {}
                  : { signal: options.signal }),
              },
            );
            if (observed.size > BigInt(Number.MAX_SAFE_INTEGER))
              throw new AnalysisResourceConstraintError(
                "ghidra:installation",
                "file-size",
                "Executable extent cannot be represented exactly by the header parser",
                {
                  maximum_bytes: Number.MAX_SAFE_INTEGER,
                  observed_bytes: observed.size.toString(),
                },
                {
                  diagnostics: { path, stage: "native_decompiler_header" },
                  ...fixedAllowanceOptions(
                    "The header parser's exactly representable executable extent",
                    "parser",
                    { limit: Number.MAX_SAFE_INTEGER, unit: "bytes" },
                  ),
                },
              );
            completedHeader = {
              bytes: observed.bytes,
              size: Number(observed.size),
            };
            return completedHeader;
          },
          "follow",
        ),
      ),
    );
  } catch (cause: unknown) {
    return err(
      classifyProviderFailure(
        cause,
        ghidraFileDialect("ghidra:installation", {
          path,
          stage: "native_decompiler_header",
          ...(completedHeader === undefined
            ? {}
            : {
                completed_header: {
                  file_bytes: completedHeader.size,
                  examined_bytes: completedHeader.bytes.length,
                  prefix_sha256: sha256Hex(completedHeader.bytes),
                },
              }),
        }),
      ),
    );
  }
};
