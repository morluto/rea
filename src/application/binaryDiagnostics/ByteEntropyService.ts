import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { open, stat } from "node:fs/promises";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { BYTE_ENTROPY_PROVIDER } from "../../domain/investigationProviders.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import type { Evidence } from "../../domain/evidence.js";
import {
  byteEntropySchema,
  byteEntropyWindowLimit,
  createBlockEntropyCalculator,
  MAX_BYTE_ENTROPY_BLOCKS,
  entropyFromCounts,
  countByteValues,
  wholeFileByteCounts,
  inspectByteEntropyInputSchema,
  mergeEntropyRuns,
  type ByteEntropy,
} from "../../domain/native/byteEntropy.js";
import type { Result } from "../../domain/result.js";
import { ArtifactResourceScope } from "../../resources/index.js";
import {
  WindowedFileInspection,
  ZERO_SIZE_LIMITATION,
} from "./WindowedFileInspection.js";

const OPERATION = "inspect_byte_entropy";

/** Offline byte observations shared by CLI and MCP, with one file-wide read. */
export class ByteEntropyService {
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
        provider: BYTE_ENTROPY_PROVIDER,
        inputSchema: inspectByteEntropyInputSchema,
        reportSchema: byteEntropySchema,
        activity: "entropy inspection",
        descriptorLabel: "byte-entropy",
        unreadableMessage: "Could not read complete byte entropy evidence.",
        parameters: (input) => ({
          path: input.path,
          block_size: input.block_size,
          offset: input.offset,
          ...(input.length === undefined ? {} : { length: input.length }),
        }),
        begin: (input, window) => {
          const selectedBlocks = Math.ceil(window.length / input.block_size);
          if (selectedBlocks > MAX_BYTE_ENTROPY_BLOCKS)
            throw new AnalysisResourceConstraintError(
              OPERATION,
              "capacity",
              `Selected window would produce ${String(selectedBlocks)} blocks; the limit is ${String(MAX_BYTE_ENTROPY_BLOCKS)}. Choose a shorter window or a larger block size.`,
              {
                max_blocks: MAX_BYTE_ENTROPY_BLOCKS,
                requested_blocks: selectedBlocks,
                block_size: input.block_size,
                window_length: window.length,
              },
              {
                retryable: false,
                limit: byteEntropyWindowLimit(
                  input.block_size,
                  window.length,
                  window.size - window.offset,
                ),
              },
            );
          const blocks: ByteEntropy["blocks"] = [];
          const counts = wholeFileByteCounts();
          const computeBlockEntropy = createBlockEntropyCalculator(counts);
          return {
            // Every admitted power-of-two block size divides the shared
            // physical read size, so only the window's final block is short.
            chunk: (bytes, position, selected) => {
              if (!selected) {
                countByteValues(bytes, counts);
                return;
              }
              for (
                let offset = 0;
                offset < bytes.length;
                offset += input.block_size
              ) {
                const block = bytes.subarray(offset, offset + input.block_size);
                blocks.push({
                  offset: position + offset,
                  length: block.length,
                  entropy: computeBlockEntropy(block),
                });
              }
            },
            finish: (sha256) => {
              const thresholds = { high: 7.2, low: 1.0 };
              return {
                artifact: { path: input.path, bytes: window.size, sha256 },
                block_size: input.block_size,
                window: { offset: window.offset, length: window.length },
                file_entropy: entropyFromCounts(counts, window.size),
                thresholds,
                blocks,
                runs: mergeEntropyRuns(blocks, thresholds),
                limitations: [
                  "Entropy does not prove encryption; compressed and encrypted bytes cannot be distinguished by this measure.",
                  "Entropy is rounded to four decimal places; thresholds classify those reported values. Small blocks can underestimate entropy.",
                  "The file-wide hash and entropy cover the entire file; blocks and runs cover only the selected window. Empty input has entropy 0 by convention.",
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
