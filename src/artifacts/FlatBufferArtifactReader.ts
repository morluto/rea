import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { flatbufferMetadataSchema } from "../domain/formatMetadata/flatbufferMetadata.js";
import {
  FLATBUFFER_FORMAT,
  FLATBUFFER_MAX_FILE_BYTES,
} from "../domain/flatbuffer/flatbufferLimits.js";
import { parseFlatBufferSummary } from "../domain/flatbuffer/flatbufferParser.js";
import {
  artifactFixedLimitFailure,
  artifactParseFailure,
  yieldArtifactRead,
  type ArtifactEntry,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import { RootObservationArtifactReader } from "./RootObservationArtifactReader.js";

export class FlatBufferArtifactReader extends RootObservationArtifactReader {
  readonly format = FLATBUFFER_FORMAT;

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "FlatBuffer", admitted);
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.prepareEntries(signal);
    options?.onCoverage?.({
      status: "complete",
      limitations: [...this.limitations],
    });
    yield* [] as readonly ArtifactEntry[];
    await yieldArtifactRead(signal);
  }

  protected async prepareObservation(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.source.read(signal);
    if (initial.size > FLATBUFFER_MAX_FILE_BYTES)
      throw artifactFixedLimitFailure(
        {
          name: "The FlatBuffer file allowance",
          kind: "bytes",
          limit: FLATBUFFER_MAX_FILE_BYTES,
          unit: "bytes",
        },
        `FlatBuffer file is ${String(initial.size)} bytes, above the ${String(FLATBUFFER_MAX_FILE_BYTES)}-byte allowance.`,
        "capacity",
      );
    const bytes = await readArtifactFileBytes(
      FLATBUFFER_FORMAT,
      handle,
      0,
      initial.size,
      initial.size,
      signal,
    );
    await this.source.read(signal);
    const parsed = parseFlatBufferSummary(bytes, initial.size);
    if (!parsed.ok) throw artifactParseFailure(parsed.error, signal);
    const summary = parsed.value;
    this.publishObservation(
      flatbufferMetadataSchema.parse({
        kind: "flatbuffer",
        file_bytes: summary.fileBytes,
        file_identifier: summary.fileIdentifier,
        root_offset: summary.rootOffset,
        table_count: summary.tableCount,
        field_count: summary.fieldCount,
        string_count: summary.stringCount,
        vector_count: summary.vectorCount,
        truncated: summary.truncated,
        tables: summary.tables.map((table) => ({
          path: table.path,
          offset: table.offset,
          vtable_offset: table.vtableOffset,
          vtable_bytes: table.vtableBytes,
          table_bytes: table.tableBytes,
          fields: table.fields.map((field) => ({
            slot: field.slot,
            offset: field.offset,
            kind: field.kind,
            target_offset: field.targetOffset,
            length: field.length,
            element_kind: field.elementKind,
            preview: field.preview,
          })),
        })),
        diagnostics: summary.diagnostics.map((diagnostic) => ({
          offset: diagnostic.offset,
          code: diagnostic.code,
          message: diagnostic.message,
        })),
      }),
      summary.limitations,
    );
  }
}
