import { parseDxbc } from "../domain/dxbc.js";
import type { DxbcMetadata } from "../domain/formatMetadata/dxbcMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";
import { readShader } from "./readShader.js";

export class DxbcArtifactReader extends PositionalArtifactReader<DxbcMetadata> {
  override readonly format = "dxbc" as const;
  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "DXBC", admitted);
  }
  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<DxbcMetadata>> {
    const { metadata, limitations } = await readShader(
      await this.verifyCarrier(signal),
      this.format,
      parseDxbc,
      signal,
    );
    return {
      formatMetadata: metadata,
      coverage: readerCoverageFromLimitations(limitations),
      entries: metadata.parts.map((part) => {
        const unknown = part.known_name === "unknown";
        const label = /^[A-Za-z0-9]{4}$/u.test(part.fourcc)
          ? part.fourcc
          : Buffer.from(part.fourcc, "latin1").toString("hex");
        const path = `part-${String(part.index)}-${label}.stored`;
        return positionalRegionEntry(
          { path, offset: part.offset, length: part.size },
          this.format,
          { kind: "dxbc-part", ...part },
          unknown
            ? ["Unknown DXBC part encoding. The stored payload is opaque."]
            : [],
        );
      }),
    };
  }
}
