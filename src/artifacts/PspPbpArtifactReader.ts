import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import {
  buildPspPbpContainer,
  checkParamSfoByteLimit,
  parsePspPbpHeader,
  PSP_PBP_FORMAT,
  PSP_PBP_HEADER_BYTES,
  PSP_PBP_PARAM_SFO_BYTES_LIMIT,
  PSP_PBP_PARAM_SFO_DECODED_BYTES_LIMIT,
  PSP_PBP_PARAM_SFO_ENTRIES_LIMIT,
  type PspPbpMetadata,
} from "../domain/pspPbp.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactFixedLimitFailure,
  artifactParseFailure,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const paramSfoLimitFailure = (
  cause: ParseFailureError,
): ReturnType<typeof artifactFixedLimitFailure> | undefined => {
  if (cause.failure.kind !== "limit") return undefined;
  const { name, maximum } = cause.failure.limit;
  if (name === PSP_PBP_PARAM_SFO_BYTES_LIMIT)
    return artifactFixedLimitFailure(
      {
        name: "The PSP PBP PARAM.SFO byte allowance",
        kind: "parser",
        limit: maximum,
        unit: "bytes",
      },
      cause.message,
      "memory",
      { cause },
    );
  if (name === PSP_PBP_PARAM_SFO_DECODED_BYTES_LIMIT)
    return artifactFixedLimitFailure(
      {
        name: "The PSP PBP PARAM.SFO decoded byte allowance",
        kind: "parser",
        limit: maximum,
        unit: "bytes",
      },
      cause.message,
      "memory",
      { cause },
    );
  if (name === PSP_PBP_PARAM_SFO_ENTRIES_LIMIT)
    return artifactFixedLimitFailure(
      {
        name: "The PSP PBP PARAM.SFO entry allowance",
        kind: "parser",
        limit: maximum,
        unit: "entries",
      },
      cause.message,
      "capacity",
      { cause },
    );
  return undefined;
};

/**
 * Sony PSP PBP container (`\x00PBP`): 40-byte header, embedded `PARAM.SFO`
 * (`\x00PSF`) metadata table, and stored section byte ranges. `~PSP` encrypted
 * `DATA.PSP` payloads stay listed with their stored range and `encrypted: true`
 * and are never decrypted or opened as plaintext. Nothing is executed.
 */
export class PspPbpArtifactReader extends PositionalArtifactReader<PspPbpMetadata> {
  override readonly format = PSP_PBP_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "Sony PSP PBP", admitted);
  }

  formatMetadata(): PspPbpMetadata | undefined {
    const metadata = this.preparedFormatMetadata;
    return metadata === undefined ? undefined : structuredClone(metadata);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<PspPbpMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const read = (offset: number, length: number): Promise<Buffer> =>
      readArtifactFileBytes(
        this.format,
        handle,
        offset,
        length,
        initial.size,
        signal,
      );

    let container: ReturnType<typeof buildPspPbpContainer>;
    try {
      const headerBytes = await read(
        0,
        Math.min(PSP_PBP_HEADER_BYTES, initial.size),
      );
      this.assertOpen(signal);
      const header = parsePspPbpHeader(headerBytes, initial.size);

      const paramSfoSlot = header.slots[0]!;
      checkParamSfoByteLimit(paramSfoSlot);
      const paramSfoBytes =
        paramSfoSlot.inBounds && paramSfoSlot.length > 0
          ? await read(paramSfoSlot.offset, paramSfoSlot.length)
          : undefined;
      this.assertOpen(signal);

      const dataPspSlot = header.slots[6]!;
      const dataPspAvailable =
        dataPspSlot.offset < initial.size
          ? Math.min(4, dataPspSlot.length, initial.size - dataPspSlot.offset)
          : 0;
      const dataPspPrefix =
        dataPspAvailable > 0
          ? await read(dataPspSlot.offset, dataPspAvailable)
          : undefined;
      this.assertOpen(signal);

      container = buildPspPbpContainer(header, paramSfoBytes, dataPspPrefix);
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError) {
        const limitFailure = paramSfoLimitFailure(cause);
        if (limitFailure !== undefined) throw limitFailure;
        throw artifactParseFailure(cause, signal);
      }
      throw cause;
    }

    const expansionBudget =
      this.expandedBytes ?? artifactExpansionBudgetBytes(initial.size);
    let declaredBytes = 0n;
    // Encrypted regions are never opened, so they cost no plaintext work.
    for (const region of container.regions)
      if (!region.encrypted) declaredBytes += BigInt(region.length);
    if (declaredBytes > BigInt(expansionBudget))
      throw artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        expansionBudget,
        "bytes",
        declaredBytes,
        "memory",
      );

    const entries = container.regions.map((region) => ({
      ...positionalRegionEntry(region, PSP_PBP_FORMAT, region.metadata),
      encrypted: region.encrypted,
    }));

    return {
      entries,
      coverage: {
        status: container.limitations.length === 0 ? "complete" : "unknown",
        limitations: [...container.limitations],
      },
      formatMetadata: container.metadata,
    };
  }
}
