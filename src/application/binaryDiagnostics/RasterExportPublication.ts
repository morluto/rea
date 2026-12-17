import type { SafeOutputFile } from "../../resources/index.js";
import { Readable } from "node:stream";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import {
  AnalysisCleanupLease,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  SafeOutputTree,
  SafeOutputTreeCreationFailure,
  outputDirectoryAdmissionRefusal,
} from "../../resources/index.js";
import {
  AnalysisOutputError,
  fixedCeilingConstraint,
  parameterBudgetConstraint,
  cancelledBy,
  isAborted,
} from "../../domain/analysisErrorCore.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../../providers/classifyProviderFailure.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import type { Evidence } from "../../domain/evidence.js";
import { REA_WORKFLOW_PROVIDER } from "../../domain/investigationProviders.js";
import { DEFAULT_RASTER_EXPORT_BYTES } from "../../domain/native/structuredRasterExport.js";
export const RASTER_EXPORT_OPERATION = "export_structured_raster_resources";
export const RASTER_EXPORT_LIMITS = {
  resource_outcomes: 4096,
  output_files: 8194,
} as const;
export function rasterExportCapacity(
  reason: string,
  ceiling: keyof typeof RASTER_EXPORT_LIMITS,
) {
  return fixedCeilingConstraint(RASTER_EXPORT_OPERATION, "capacity", reason, {
    name: `Raster export ${ceiling}`,
    kind: "input",
    limit: RASTER_EXPORT_LIMITS[ceiling],
    unit: "items",
    narrowing: "Select fewer resources or smaller raster hypotheses.",
  });
}
export const throwIfRasterExportCancelled = (signal?: AbortSignal): void => {
  if (isAborted(signal)) throw cancelledBy(RASTER_EXPORT_OPERATION, signal);
};

export const rasterExportFailureDialect = (): ProviderFailureDialect => ({
  providerId: REA_WORKFLOW_PROVIDER.id,
  operation: RASTER_EXPORT_OPERATION,
  unclassified: (cause, details) =>
    new AnalysisOutputError(
      RASTER_EXPORT_OPERATION,
      "Raster export publication failed.",
      { ...details, cause },
    ),
});
export interface RasterExportWriter {
  write(path: string, bytes: Uint8Array): Promise<SafeOutputFile>;
  assertOutputBytes(bytes: number, reason?: string): void;
  readonly publishedBytes: number;
  readonly fileCount: number;
}
/** Owns exclusive output, rollback retry, and the commit point independently of source reads. */
export class RasterExportPublication {
  private readonly resources = new ArtifactResourceScope();
  constructor(
    private readonly trees: Pick<
      typeof SafeOutputTree,
      "create" | "checkDestination"
    > = SafeOutputTree,
  ) {}
  close(): Promise<void> {
    return this.resources.close();
  }
  async publish<T>(
    destination: string,
    produce: (writer: RasterExportWriter) => Promise<T>,
    observation: (value: T) => Evidence,
    signal?: AbortSignal,
    maxBytes = DEFAULT_RASTER_EXPORT_BYTES,
    admittedScope?: ArtifactResourceScope,
  ): Promise<T> {
    const publish = () =>
      this.publishOwned(
        destination,
        produce,
        observation,
        signal,
        maxBytes,
        admittedScope ?? this.resources,
      );
    // The export service holds shared admission from source read through commit.
    return admittedScope === undefined
      ? this.resources.run(publish)
      : publish();
  }
  private async publishOwned<T>(
    destination: string,
    produce: (writer: RasterExportWriter) => Promise<T>,
    observation: (value: T) => Evidence,
    signal: AbortSignal | undefined,
    maxBytes: number,
    resources: ArtifactResourceScope,
  ): Promise<T> {
    let tree: SafeOutputTree | undefined, receipt: T | undefined;
    let committing = false;
    try {
      throwIfRasterExportCancelled(signal);
      await this.trees.checkDestination(destination);
      throwIfRasterExportCancelled(signal);
      tree = await this.trees.create(destination);
      const writer = createExportWriter(tree, maxBytes, signal);
      receipt = await produce(writer);
      // Validate the deliverable before committing. Do not allow post-commit cancellation to erase it.
      observation(receipt);
      throwIfRasterExportCancelled(signal);
      committing = true;
      await tree.commit(signal);
      return receipt;
    } catch (cause) {
      if (cause instanceof SafeOutputTreeCreationFailure) tree = cause.tree;
      const primary = classifyProviderFailure(
        outputDirectoryAdmissionRefusal(
          RASTER_EXPORT_OPERATION,
          "output_directory",
          cause,
        ),
        rasterExportFailureDialect(),
      );
      const owned = tree;
      const lease =
        owned === undefined
          ? undefined
          : new AnalysisCleanupLease(async () => {
              await owned.rollback();
            }, [destination]);
      // Cleanup reported by acquisition or commit belongs to this exact tree.
      // A producer failure may carry a different resource's cleanup.
      if (
        (committing || cause instanceof SafeOutputTreeCreationFailure) &&
        cause instanceof ArtifactReaderFailure &&
        cause.cleanup !== undefined
      )
        lease?.bindCleanupError(primary);
      try {
        await lease?.release();
      } catch (cleanupCause) {
        const cleanup = new ProviderCleanupError(
          REA_WORKFLOW_PROVIDER.id,
          [destination],
          {},
          {
            operation: RASTER_EXPORT_OPERATION,
            cause: cleanupCause,
            remediationAction:
              "Retry cleanup before exporting to a new destination.",
          },
        );
        if (lease) {
          resources.retain({
            kind: "lease",
            resource: destination,
            lease,
          });
          lease.bindCleanupError(cleanup);
        }
        if (tree?.published && receipt !== undefined)
          primary.retainPartialObservation(observation(receipt));
        throw analysisErrorWithCleanupDependencies(
          primary,
          cleanup,
          RASTER_EXPORT_OPERATION,
        );
      }
      if (tree?.published && receipt !== undefined) return receipt;
      throw primary;
    }
  }
}

function createExportWriter(
  owned: SafeOutputTree,
  maxBytes: number,
  signal?: AbortSignal,
): RasterExportWriter {
  let count = 0,
    total = 0;

  function assertOutputBytes(
    bytes: number,
    reason = "Aggregate raster export byte budget exceeded, including metadata.",
  ): void {
    if (bytes <= maxBytes - total) return;
    throw parameterBudgetConstraint(
      RASTER_EXPORT_OPERATION,
      "capacity",
      reason,
      { max_output_bytes: maxBytes },
      {
        control_kind: "parameter",
        parameter: "max_output_bytes",
        effective_value: maxBytes,
        unit: "bytes",
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        default_value: DEFAULT_RASTER_EXPORT_BYTES,
        applies_at: "next_call",
      },
    );
  }

  return {
    assertOutputBytes,
    get publishedBytes() {
      return total;
    },
    get fileCount() {
      return count;
    },
    async write(path, bytes) {
      throwIfRasterExportCancelled(signal);
      assertOutputBytes(bytes.byteLength);
      if (count >= RASTER_EXPORT_LIMITS.output_files)
        throw rasterExportCapacity(
          "Raster export file allowance exceeded.",
          "output_files",
        );
      total += bytes.byteLength;
      count++;
      return owned.write(
        path,
        Readable.from([bytes]),
        {
          sha256: sha256Hex(bytes),
          bytes: bytes.byteLength,
        },
        signal,
      );
    },
  };
}
