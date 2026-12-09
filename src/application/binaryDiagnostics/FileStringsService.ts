import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { open, stat } from "node:fs/promises";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { FILE_STRINGS_PROVIDER } from "../../domain/investigationProviders.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  createFileStringScanner,
  fileStringsSchema,
  inspectFileStringsInputSchema,
  MAX_FILE_STRINGS,
  MAX_FILE_STRING_VALUE_CHARACTERS,
} from "../../domain/native/fileStrings.js";
import { parameterBudgetLimit } from "../../domain/parameterBudget.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import type { Result } from "../../domain/result.js";
import { ArtifactResourceScope } from "../../resources/index.js";
import {
  WindowedFileInspection,
  ZERO_SIZE_LIMITATION,
} from "./WindowedFileInspection.js";

const OPERATION = "inspect_file_strings";

/** Printable strings of any local file, shared by CLI and MCP, with one file-wide read. */
export class FileStringsService {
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
        provider: FILE_STRINGS_PROVIDER,
        inputSchema: inspectFileStringsInputSchema,
        reportSchema: fileStringsSchema,
        activity: "string inspection",
        descriptorLabel: "file-strings",
        unreadableMessage: "Could not read complete file string evidence.",
        parameters: (input) => ({
          path: input.path,
          min_length: input.min_length,
          encodings: input.encodings,
          offset: input.offset,
          ...(input.length === undefined ? {} : { length: input.length }),
        }),
        begin: (input, window) => {
          const scanner = createFileStringScanner({
            minLength: input.min_length,
            encodings: input.encodings,
            window,
            fileBytes: window.size,
          });
          return {
            chunk: (bytes, position, selected) => {
              // After the cap is reached the rest is hashed but not decoded.
              if (selected && !scanner.overflowed)
                scanner.push(bytes, position);
            },
            finish: (sha256) => {
              const scanned = scanner.finish();
              if ("overflow" in scanned) {
                const fitting = scanned.overflow.completeBefore - window.offset;
                throw parseLimitConstraint(
                  OPERATION,
                  "capacity",
                  decodeLimit(
                    "file-strings",
                    `The selected window holds more than ${String(MAX_FILE_STRINGS)} strings. A window of ${String(fitting)} bytes from offset ${String(window.offset)} fits; page the file with later offsets, or raise min_length.`,
                    { name: "strings per window", maximum: MAX_FILE_STRINGS },
                  ),
                  {
                    retryable: false,
                    reportedLimitContext: {
                      window_offset: window.offset,
                      window_length: window.length,
                      fitting_length: fitting,
                    },
                    limit: parameterBudgetLimit(
                      "length",
                      {
                        minimum: 0,
                        maximum: fitting,
                        default_value: window.size - window.offset,
                        unit: "bytes",
                      },
                      window.length,
                    ),
                  },
                );
              }
              return {
                artifact: { path: input.path, bytes: window.size, sha256 },
                window: { offset: window.offset, length: window.length },
                min_length: input.min_length,
                encodings: input.encodings,
                encoding_counts: input.encodings.map((encoding) => ({
                  encoding,
                  count: scanned.counts[encoding],
                })),
                strings: scanned.strings,
                limitations: [
                  "Strings are runs of printable characters, not parsed structure; a run can join unrelated fields or be coincidental bytes.",
                  "UTF-16 strings are reported only when every code unit is a printable Latin-1 character. With both UTF-16 byte orders selected, the same bytes can appear once in each order, shifted by one byte.",
                  `A value holds at most ${String(MAX_FILE_STRING_VALUE_CHARACTERS)} characters; length and byte_length describe the whole string.`,
                  "The file-wide hash covers the entire file; strings cover only the selected window.",
                  ...(window.size === 0 ? [ZERO_SIZE_LIMITATION] : []),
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
