import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import { hasHermesBytecodeHeader } from "../domain/javascript/hermesBytecode.js";
import { truncatedInput } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure, malformedArtifact } from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const HEADER_BYTES = 12;

export class HermesBytecodeArtifactReader extends PositionalArtifactReader<never> {
  override readonly format = "hermes-bytecode" as const;
  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "Hermes bytecode", admitted);
  }
  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<never>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const available = Math.min(initial.size, HEADER_BYTES);
    const prefix = await readArtifactFileBytes(
      "hermes-bytecode",
      handle,
      0,
      available,
      initial.size,
      signal,
    );
    if (!hasHermesBytecodeHeader(prefix))
      throw malformedArtifact(
        "hermes-bytecode",
        "Hermes bytecode magic does not match",
      );
    if (available < HEADER_BYTES) {
      const extent = {
        availableBytes: initial.size,
        requiredBytes: HEADER_BYTES,
      };
      throw artifactParseFailure(
        truncatedInput(
          "hermes-bytecode",
          `Hermes bytecode header needs its 8-byte magic and 4-byte version; the file holds ${String(initial.size)}`,
          { offset: 0, field: "header", extent },
        ),
        signal,
      );
    }
    return { entries: [], coverage: { status: "complete", limitations: [] } };
  }
}
