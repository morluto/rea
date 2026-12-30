import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { open, stat } from "node:fs/promises";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { FILE_BYTES_PROVIDER } from "../../domain/investigationProviders.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisArtifactChangedError } from "../../domain/analysisErrorCore.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  asciiOfBytes,
  fileBytesSchema,
  inspectFileBytesInputSchema,
} from "../../domain/native/fileBytes.js";
import type { Result } from "../../domain/result.js";
import { ArtifactResourceScope } from "../../resources/index.js";
import { WindowedFileInspection } from "./WindowedFileInspection.js";

const OPERATION = "read_file_bytes";

export class FileBytesService {
  readonly #inspection;

  constructor(
    files: Pick<typeof import("node:fs/promises"), "open" | "stat"> = {
      open,
      stat,
    },
    resources: ArtifactResourceScope = new ArtifactResourceScope(),
    platform: NodeJS.Platform = HOST_PLATFORM.platform,
  ) {
    this.#inspection = new WindowedFileInspection(
      {
        operation: OPERATION,
        provider: FILE_BYTES_PROVIDER,
        inputSchema: inspectFileBytesInputSchema,
        reportSchema: fileBytesSchema,
        activity: "byte reading",
        descriptorLabel: "file-bytes",
        unreadableMessage: "Could not read complete file byte evidence.",
        parameters: (input) => ({
          path: input.path,
          offset: input.offset,
          length: input.length,
          ...(input.expected_sha256 === undefined
            ? {}
            : { expected_sha256: input.expected_sha256 }),
        }),
        begin: (input, window) => {
          const selected = Buffer.alloc(window.length);
          return {
            chunk: (bytes, position, isSelected) => {
              if (isSelected) selected.set(bytes, position - window.offset);
            },
            finish: (sha256) => {
              const expected = input.expected_sha256?.toLowerCase();
              if (expected !== undefined && expected !== sha256)
                throw new AnalysisArtifactChangedError(
                  OPERATION,
                  input.path,
                  `File SHA-256 ${sha256} does not match expected_sha256 ${expected}; no bytes were returned.`,
                );
              const end = window.offset + window.length;
              return {
                artifact: { path: input.path, bytes: window.size, sha256 },
                window: { offset: window.offset, length: window.length },
                hex: selected.toString("hex"),
                ascii: asciiOfBytes(selected),
                next_offset: end < window.size ? end : null,
                limitations: [
                  "Offsets are raw file offsets, not load or virtual addresses.",
                  "The file-wide hash covers the entire file; hex and ascii cover only the selected window.",
                  "ascii is a display aid that maps each byte to one character, not decoded text.",
                ],
              };
            },
          };
        },
      },
      files,
      resources,
      platform,
    );
  }

  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return this.#inspection.inspect(rawInput, options);
  }

  close(): Promise<void> {
    return this.#inspection.close();
  }
}
