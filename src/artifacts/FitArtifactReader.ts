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
  assertArtifactReadLength,
  type ArtifactReaderTraversal,
  malformedArtifact,
  truncatedArtifactFor,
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
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import { admitRepeatedStoredRanges } from "./artifactExpansionAdmission.js";
import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

const truncatedTree = truncatedArtifactFor("fit", "FIT devicetree");

const admittedTreeSize = (prefix: Buffer, fileSize: number): number => {
  let totalsize: number;
  try {
    ({ totalsize } = readDevicetreeHeader(prefix).header);
  } catch (cause) {
    if (!(cause instanceof BinaryFormatFailure)) throw cause;
    const site = { cause, offset: 0, field: "devicetree-header" };
    if (cause.failure.kind === "truncated")
      throw truncatedTree(cause.message, { ...site, ...cause.failure.extent });
    throw malformedArtifact(
      "fit",
      `FIT devicetree header: ${cause.message}`,
      site,
    );
  }
  if (totalsize > fileSize)
    throw truncatedTree(
      `totalsize ${String(totalsize)} exceeds the ${String(fileSize)}-byte file`,
      {
        offset: 0,
        field: "totalsize",
        availableBytes: fileSize,
        requiredBytes: totalsize,
      },
    );
  if (totalsize > MAX_DEVICETREE_FILE_BYTES)
    throw new ArtifactReaderFailure(
      "limit",
      `FIT devicetree is ${String(totalsize)} bytes, above the fixed 16 MiB devicetree allowance; embedded image data this large is not supported (mkimage -E stores data externally). No runtime override.`,
      { boundary: "memory" },
    );
  return totalsize;
};

interface FitCarrierRead {
  readonly handle: Pick<FileHandle, "read">;
  readonly assertActive: () => void;
}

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
  const { memoryReservations } = structure;
  if (memoryReservations !== null) {
    const { count, firstOffset } = memoryReservations;
    const noun = count === 1 ? "reservation" : "reservations";
    limitations.push(
      `The FIT devicetree contains ${String(count)} memory ${noun} starting at offset ${String(firstOffset)} outside the FIT image inventory. Use inspect_devicetree to list them.`,
    );
  }
  const interiorGaps = await unexposedInteriorGaps(carrier, structure);
  limitations.push(...structure.unassignedLimitations, ...interiorGaps);
  const trailing = await unexposedTrailingBytes(carrier, structure, fileSize);
  if (trailing !== undefined) limitations.push(trailing);
  return {
    status:
      undecodable.length === 0 &&
      memoryReservations === null &&
      structure.unassignedLimitations.length === 0 &&
      interiorGaps.length === 0 &&
      trailing === undefined
        ? "complete"
        : "unknown",
    limitations,
  };
};

export class FitArtifactReader extends PositionalArtifactReader<FitMetadata> {
  override readonly format = "fit" as const;
  protected override readonly malformedEntryLabel = "FIT image";
  readonly #path: string;
  readonly #integrity: ArtifactIntegrityPolicyName;
  readonly #expandedBytes: number | undefined;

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
    const read = createExactArtifactRead(
      this.format,
      handle,
      initial.size,
      assertActive,
    );
    const prefix = await read(0, Math.min(initial.size, FDT_MAX_HEADER_BYTES));
    const totalsize = admittedTreeSize(prefix, initial.size);
    const structure = readFitStructure(
      await read(0, totalsize),
      this.#path,
      initial.size,
    );
    admitRepeatedStoredRanges(
      structure.images,
      (image) => image.size,
      initial.size,
      this.#expandedBytes,
    );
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
    if (image.size > 0) {
      const chunks = readFileHandleChunks(handle, {
        start: image.start,
        end: image.start + image.size - 1,
        signal,
        cancellationFailure: hashReadCancelled,
      });
      for await (const chunk of chunks as AsyncIterable<Buffer>) {
        this.assertOpen(signal);
        for (const { digest } of digests) digest.update(chunk);
      }
      this.assertOpen(signal);
      assertArtifactReadLength(
        "FIT image",
        image.start,
        image.size,
        Number(chunks.readCoverage().bytes),
      );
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
