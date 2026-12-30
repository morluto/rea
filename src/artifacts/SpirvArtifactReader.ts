import { parseSpirv, SPIRV_HEADER_BYTES } from "../domain/spirv.js";
import type { SpirvMetadata } from "../domain/formatMetadata/spirvMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";
import { readShader } from "./readShader.js";

export class SpirvArtifactReader extends PositionalArtifactReader<SpirvMetadata> {
  override readonly format = "spirv" as const;
  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "SPIR-V", admitted);
  }
  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<SpirvMetadata>> {
    const source = await this.verifyCarrier(signal);
    const { metadata, examinedWords, limitations } = await readShader(
      source,
      this.format,
      parseSpirv,
      signal,
    );
    const offset = SPIRV_HEADER_BYTES,
      size = source.initial.size - offset;
    return {
      formatMetadata: metadata,
      coverage: readerCoverageFromLimitations(limitations),
      entries:
        size === 0
          ? []
          : [
              positionalRegionEntry(
                { path: "instructions.bin", offset, length: size },
                this.format,
                {
                  kind: "spirv-instructions",
                  offset,
                  size,
                  examined_words: examinedWords,
                },
              ),
            ],
    };
  }
}
