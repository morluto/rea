import {
  DEFAULT_XNB_READER_LIMITS,
  artifactReaderLimitMaximum,
  type XnbReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type { XnbMetadata } from "../domain/formatMetadata/xnbMetadata.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import {
  XNB_COMPRESSED_HEADER_BYTES,
  XNB_FORMAT,
  parseXnbHeader,
  parseXnbManifest,
  type XnbManifestProblem,
} from "../domain/xnb.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure } from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const manifestLimitation = (
  { detail, requiredBytes }: XnbManifestProblem,
  payloadBytes: number,
  limit: number,
): string => {
  if (requiredBytes === null || requiredBytes > payloadBytes) return detail;
  const parameter = "artifact_limits.xnb.manifest_bytes";
  const maximum = artifactReaderLimitMaximum(parameter);
  const recovery =
    requiredBytes <= maximum
      ? `Select a larger value, up to ${String(maximum)} bytes, to read more of the list.`
      : `No larger value helps; the maximum is ${String(maximum)} bytes.`;
  return `${detail} The read stopped at ${parameter} (${String(limit)} bytes). ${recovery}`;
};

export class XnbArtifactReader extends PositionalArtifactReader<XnbMetadata> {
  override readonly format = XNB_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: XnbReaderLimits = DEFAULT_XNB_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    super(path, "XNB", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<XnbMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    try {
      const { headerBytes, facts } = parseXnbHeader(
        await read(0, Math.min(fileSize, XNB_COMPRESSED_HEADER_BYTES)),
        fileSize,
      );
      const payloadBytes = fileSize - headerBytes;
      const limitations: string[] = [];
      if (facts.declared_file_bytes !== fileSize)
        limitations.push(
          `The header declares ${String(facts.declared_file_bytes)} bytes; the file has ${String(fileSize)}.`,
        );
      let manifest: Pick<
        XnbMetadata,
        "type_reader_count" | "type_readers" | "shared_resource_count"
      > = {
        type_reader_count: null,
        type_readers: null,
        shared_resource_count: null,
      };
      if (facts.compression !== "none")
        limitations.push(
          `The payload is ${facts.compression.toUpperCase()}-compressed and was not decompressed, so its type readers are unknown.`,
        );
      else {
        const parsed = parseXnbManifest(
          await read(
            headerBytes,
            Math.min(payloadBytes, this.limits.manifest_bytes),
          ),
        );
        manifest = {
          type_reader_count: parsed.typeReaderCount,
          type_readers: parsed.typeReaders,
          shared_resource_count: parsed.sharedResourceCount,
        };
        if (parsed.problem !== null)
          limitations.push(
            manifestLimitation(
              parsed.problem,
              payloadBytes,
              this.limits.manifest_bytes,
            ),
          );
      }
      return budgetedPositionalEntries(
        {
          regions: [
            {
              path: "payload.bin",
              offset: headerBytes,
              length: payloadBytes,
              metadata: {
                kind: "xnb-entry",
                role: "payload",
                compression: facts.compression,
              },
            },
          ],
          metadata: {
            kind: "xnb",
            file_bytes: fileSize,
            ...facts,
            ...manifest,
          },
          complete: limitations.length === 0,
          limitations,
        },
        this.format,
        fileSize,
        this.expandedBytes,
      );
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
  }
}
