import type { AnalysisPartialObservation } from "../domain/analysisErrorBase.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../resources/index.js";
import { NtfsMftArtifactReader } from "./NtfsMftArtifactReader.js";
import { SystemdJournalArtifactReader } from "./SystemdJournalArtifactReader.js";
import type { FormatRecordHeader } from "../domain/analysisView/analysisViewParent.js";

export interface FormatRecordHeaderPageRequest {
  readonly path: string;
  readonly format: string;
  readonly sha256: string;
  readonly start: number;
  readonly limit: number;
  readonly signal?: AbortSignal | undefined;
  readonly resources?: ArtifactResourceScope | undefined;
}

export const readFormatRecordHeaderPage = async (
  request: FormatRecordHeaderPageRequest,
  observe?: (
    items: readonly FormatRecordHeader[],
  ) => AnalysisPartialObservation | undefined,
): Promise<readonly FormatRecordHeader[]> => {
  const reader =
    request.format === "systemd-journal"
      ? new SystemdJournalArtifactReader(request.path, undefined, {
          objectHeaderStart: request.start,
          pageSha256: request.sha256,
        })
      : request.format === "ntfs-mft"
        ? new NtfsMftArtifactReader(request.path, undefined, {
            recordHeaderStartOrdinal: request.start,
            recordHeaderResolutionLimit: Math.max(0, request.limit),
          })
        : undefined;
  if (reader === undefined)
    throw new ArtifactReaderFailure(
      "unavailable",
      `${request.format} declares no per-record header window to page`,
    );
  const resources = request.resources ?? new ArtifactResourceScope();
  return resources.run(async () => {
    const owner: ArtifactResourceOwner = {
      kind: "reader",
      resource: request.path,
      reader,
    };
    let outcome:
      | {
          readonly kind: "completed";
          readonly value: readonly FormatRecordHeader[];
        }
      | { readonly kind: "failed"; readonly cause: unknown };
    try {
      if (reader.format === "ntfs-mft")
        await reader.prepareContainer(request.sha256, request.signal);
      for await (const _entry of reader.entries(request.signal)) {
        // Windowed formats declare no members; traversal builds the window.
      }
      const metadata = reader.formatMetadata?.();
      const headers =
        metadata?.kind === "systemd-journal"
          ? metadata.object_headers
          : metadata?.kind === "ntfs-mft"
            ? metadata.record_headers
            : [];
      outcome = {
        kind: "completed",
        value: headers.slice(0, Math.max(0, request.limit)),
      };
    } catch (cause: unknown) {
      outcome = { kind: "failed", cause };
    }
    const closed = await resources.release(owner);
    if (closed.kind === "failed")
      throw resources.cleanupFailure(
        outcome.kind === "completed" ? { kind: "completed" } : outcome,
        [closed],
        outcome.kind === "completed" ? observe?.(outcome.value) : undefined,
      );
    if (outcome.kind === "failed") throw outcome.cause;
    return outcome.value;
  });
};
