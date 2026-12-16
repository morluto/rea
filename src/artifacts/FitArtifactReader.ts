import type { FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";

import type { FitMetadata } from "../domain/formatMetadata/firmwareMetadata.js";
import type { ArtifactIntegrityClaim } from "../domain/artifactIntegrity.js";
import type { ArtifactIntegrityPolicyName } from "../domain/artifactIntegrityPolicy.js";
import { BinaryFormatFailure } from "../domain/binaryContainer.js";
import {
  FDT_MAX_HEADER_BYTES,
  readDevicetreeHeader,
} from "../domain/firmware/devicetreeHeader.js";
import { MAX_DEVICETREE_FILE_BYTES } from "../domain/firmware/devicetree.js";
import {
  ArtifactReaderFailure,
  type ArtifactReaderTraversal,
  malformedArtifact,
  truncatedArtifact,
} from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";
import {
  createFitDigest,
  readFitStructure,
  type FitImageDeclaration,
  type FitStructure,
} from "./fit/FitStructure.js";
import { admitRepeatedStoredRanges } from "./artifactExpansionAdmission.js";
import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

/** An open carrier and the check that keeps a read bound to an active reader. */
interface FitCarrierRead {
  readonly handle: Pick<FileHandle, "read">;
  readonly assertActive: () => void;
}

/**
 * Describe the bytes after the FIT that no entry exposes. Only mkimage's zero
 * padding after external image data is accounted for.
 */
const unexposedTrailingBytes = async (
  { handle, assertActive }: FitCarrierRead,
  {
    extent,
    trailingPaddingLengths,
  }: Pick<FitStructure, "extent" | "trailingPaddingLengths">,
  fileSize: number,
): Promise<string | undefined> => {
  const trailing = fileSize - extent;
  if (trailing <= 0) return undefined;
  if (trailingPaddingLengths.includes(trailing)) {
    const padding = await readFileHandleRange(
      handle,
      extent,
      trailing,
      assertActive,
    );
    if (padding.length === trailing && padding.every((byte) => byte === 0))
      return undefined;
  }
  return `${String(trailing)} byte(s) after the FIT devicetree and its external image data, starting at offset ${String(extent)}, were not exposed as entries.`;
};

/** Whether every byte in `[start, start + bytes)` is zero. */
const zeroFilled = async (
  { handle, assertActive }: FitCarrierRead,
  start: number,
  bytes: number,
): Promise<boolean> => {
  const chunks = readFileHandleChunks(handle, {
    start,
    end: start + bytes - 1,
  });
  for await (const chunk of chunks as AsyncIterable<Buffer>) {
    assertActive();
    if (!chunk.every((byte) => byte === 0)) return false;
  }
  return chunks.readCoverage().bytes === BigInt(bytes);
};

/**
 * Name every unexamined gap the covered extent jumped over, in file order.
 * Only zero bytes where mkimage writes padding or fill are accounted for.
 */
const unexposedInteriorGaps = async (
  carrier: FitCarrierRead,
  { interiorGaps }: Pick<FitStructure, "interiorGaps">,
): Promise<readonly string[]> => {
  const unexposed: string[] = [];
  for (const { start, bytes, mkimageFill } of interiorGaps)
    if (!mkimageFill || !(await zeroFilled(carrier, start, bytes)))
      unexposed.push(
        `${String(bytes)} byte(s) between the FIT devicetree and its external image data, starting at offset ${String(start)}, were not exposed as entries.`,
      );
  return unexposed;
};

/**
 * Unreadable image fields and unexplained bytes inside or after the FIT both
 * leave coverage unknown. Keep each reason beside the status.
 */
const fitCoverage = async (
  carrier: FitCarrierRead,
  structure: FitStructure,
  limitations: string[],
  fileSize: number,
): Promise<ArtifactReaderTraversal> => {
  const undecodable = structure.images.filter(
    (image) => image.metadata.unreadable_fields.length > 0,
  );
  for (const image of undecodable)
    for (const limitation of image.limitations)
      if (!limitations.includes(limitation)) limitations.push(limitation);
  const interiorGaps = await unexposedInteriorGaps(carrier, structure);
  limitations.push(...interiorGaps);
  const trailing = await unexposedTrailingBytes(carrier, structure, fileSize);
  if (trailing !== undefined) limitations.push(trailing);
  return {
    status:
      undecodable.length === 0 &&
      interiorGaps.length === 0 &&
      trailing === undefined
        ? "complete"
        : "unknown",
    limitations,
  };
};

/** Inventory U-Boot FIT /images nodes as stored byte ranges without loading them. */
export class FitArtifactReader extends PositionalArtifactReader<FitMetadata> {
  override readonly format = "fit" as const;
  protected override readonly malformedEntryLabel = "FIT image";
  readonly #path: string;
  readonly #integrity: ArtifactIntegrityPolicyName;
  readonly #expandedBytes: number | undefined;

  /** `expandedBytes` is `artifact_limits.expanded_bytes`. */
  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    integrity: ArtifactIntegrityPolicyName = "fail",
    expandedBytes?: number,
  ) {
    super(path, "FIT", admitted);
    this.#path = path;
    this.#integrity = integrity;
    this.#expandedBytes = expandedBytes;
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<FitMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const assertActive = (): void => this.assertOpen(signal);
    const prefix = await readFileHandleRange(
      handle,
      0,
      FDT_MAX_HEADER_BYTES,
      assertActive,
    );
    let totalsize: number;
    try {
      ({ totalsize } = readDevicetreeHeader(prefix).header);
    } catch (cause) {
      if (cause instanceof BinaryFormatFailure)
        throw malformedArtifact(
          "fit",
          `FIT devicetree header: ${cause.message}`,
          {
            cause,
            offset: 0,
            field: "devicetree-header",
          },
        );
      throw cause;
    }
    if (totalsize > initial.size)
      throw truncatedArtifact(
        "fit",
        `FIT devicetree is truncated: totalsize ${String(totalsize)} exceeds the ${String(initial.size)}-byte file`,
        {
          offset: 0,
          field: "totalsize",
          availableBytes: initial.size,
          requiredBytes: totalsize,
        },
      );
    if (totalsize > MAX_DEVICETREE_FILE_BYTES)
      throw new ArtifactReaderFailure(
        "limit",
        `FIT devicetree is ${String(totalsize)} bytes, above the fixed 16 MiB devicetree allowance; embedded image data this large is not supported (mkimage -E stores data externally). No runtime override.`,
        { boundary: "memory" },
      );
    // Only the devicetree is read; external image data stays on disk.
    const structure = readFitStructure(
      await readFileHandleRange(handle, 0, totalsize, assertActive),
      this.#path,
      initial.size,
    );
    // image-data links repeat one range; every image is hashed and extracted,
    // so charge each one against the expansion budget before hashing.
    const sizes = structure.images.map(({ size }) => size);
    admitRepeatedStoredRanges(sizes, initial.size, this.#expandedBytes);
    const entries: PositionalArtifactEntry[] = [];
    const limitations = [...structure.limitations];
    let index = 0;
    for (const image of structure.images) {
      if (index % 256 === 0) await setImmediate();
      index += 1;
      this.assertOpen(signal);
      const hashResult = await this.#verifyHashes(image, signal);
      limitations.push(...hashResult.limitations);
      entries.push({
        path: `images/${image.name}.bin`,
        sourcePath: `/images/${image.name}`,
        kind: "file" as const,
        declaredSize: image.size,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: image.start,
        declaredIntegrity: hashResult.declaredIntegrity,
        unpacked: false,
        limitations: [...image.limitations, ...hashResult.limitations],
        adapterKey: `fit:${String(image.index)}`,
        formatMetadata:
          hashResult.mismatches === 0
            ? image.metadata
            : {
                ...image.metadata,
                hashes_verified: Math.max(
                  0,
                  image.metadata.hashes_verified - hashResult.mismatches,
                ),
              },
      });
    }
    return {
      entries,
      coverage: await fitCoverage(
        { handle, assertActive },
        structure,
        limitations,
        initial.size,
      ),
      formatMetadata: structure.metadata,
    };
  }

  /** One streamed pass per image feeds every supported digest. */
  async #verifyHashes(
    image: FitImageDeclaration,
    signal?: AbortSignal,
  ): Promise<{
    readonly mismatches: number;
    readonly limitations: readonly string[];
    readonly declaredIntegrity: ArtifactIntegrityClaim | null;
  }> {
    const digests = image.hashes.flatMap((hash) => {
      const digest = createFitDigest(hash.algo);
      return digest === undefined ? [] : [{ hash, digest }];
    });
    if (digests.length === 0)
      return { mismatches: 0, limitations: [], declaredIntegrity: null };
    const { handle } = await this.verifyCarrier(signal);
    if (image.size > 0)
      for await (const chunk of readFileHandleChunks(handle, {
        start: image.start,
        end: image.start + image.size - 1,
        signal,
        cancellationFailure: hashReadCancelled,
      }) as AsyncIterable<Buffer>) {
        this.assertOpen(signal);
        for (const { digest } of digests) digest.update(chunk);
      }
    const limitations: string[] = [];
    let mismatches = 0;
    let declaredIntegrity: ArtifactIntegrityClaim | null = null;
    for (const { hash, digest } of digests) {
      const computed = digest.digest();
      if (!computed.equals(hash.value)) {
        const message = `FIT image ${image.name} ${hash.node} ${hash.algo} does not match: declared ${hash.value.toString("hex")}, computed ${computed.toString("hex")}`;
        if (this.#integrity === "fail")
          throw new ArtifactReaderFailure("integrity", message, {
            integrityCheck: "declared-digest",
          });
        mismatches += 1;
        limitations.push(message);
        if (
          declaredIntegrity === null &&
          (hash.algo === "sha256" || hash.algo === "md5")
        ) {
          declaredIntegrity = {
            algorithm: hash.algo,
            digest: hash.value.toString("hex"),
          };
        }
      }
    }
    return { mismatches, limitations, declaredIntegrity };
  }
}

const hashReadCancelled = (reason: unknown): ArtifactReaderFailure =>
  new ArtifactReaderFailure("cancelled", "FIT read cancelled", {
    cause: reason,
  });
