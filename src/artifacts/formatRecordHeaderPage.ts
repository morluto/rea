import type { AnalysisPartialObservation } from "../domain/analysisErrorBase.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  type ArtifactResourceOwner,
} from "../resources/index.js";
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
  if (request.format !== "systemd-journal")
    throw new ArtifactReaderFailure(
      "unavailable",
      `${request.format} declares no per-record header window to page`,
    );
  const reader = new SystemdJournalArtifactReader(request.path, undefined, {
    objectHeaderStart: request.start,
    pageSha256: request.sha256,
  });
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
      for await (const _entry of reader.entries(request.signal)) {
        // Windowed formats declare no members; traversal builds the window.
      }
      const metadata = reader.formatMetadata?.();
      outcome = {
        kind: "completed",
        value:
          metadata?.kind === "systemd-journal"
            ? metadata.object_headers.slice(0, Math.max(0, request.limit))
            : [],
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
