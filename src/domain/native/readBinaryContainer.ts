import {
  BinaryFormatFailure,
  claimsElfImage,
  type BinaryContainer,
} from "../binaryContainer.js";
import {
  classifyFatContainerEvidence,
  MACHO_FORMAT,
  readFatContainerHeader,
  readFatHeaderPrefix,
  readMachoHeaderPrefixFacts,
} from "../apple/machoContainer.js";
import { readUniversalMachoImageFromReader } from "../apple/machoImageSelection.js";
import {
  readElfImage,
  readElfImageCooperative,
  readElfImageFromReader,
} from "./elfImage.js";
import type { ZstandardFramePause } from "../compression/zstandardExactFrame.js";
import { readPeImage, readPeImageFromReader } from "./peImage.js";
import {
  readMachoImage,
  readMachoImageFromReader,
} from "../apple/machoImage.js";
import type { ByteSource } from "../byteSource.js";

export const readBinaryContainer = (
  bytes: Buffer,
  operation: string,
  structureBytes?: number,
): BinaryContainer =>
  claimsElfImage(bytes, bytes.length)
    ? readElfImage(
        bytes,
        operation,
        structureBytes === undefined ? undefined : { structureBytes },
      )
    : readNonElfContainer(bytes, structureBytes);

export const readBinaryContainerCooperative = async (
  bytes: Buffer,
  operation: string,
  pause: ZstandardFramePause,
  structureBytes?: number,
): Promise<BinaryContainer> =>
  claimsElfImage(bytes, bytes.length)
    ? readElfImageCooperative(
        bytes,
        operation,
        pause,
        structureBytes === undefined ? undefined : { structureBytes },
      )
    : readNonElfContainer(bytes, structureBytes);

export const readBinaryContainerFromReader = async (
  source: ByteSource,
  operation: string,
  pause: ZstandardFramePause,
  structureBytes?: number,
): Promise<BinaryContainer> => {
  const probeLength = Math.min(source.size, 64);
  const prefix =
    source.prefix !== undefined && source.prefix.length >= probeLength
      ? source.prefix.subarray(0, probeLength)
      : probeLength === 0
        ? Buffer.alloc(0)
        : await source.readRange(0, probeLength);
  if (claimsElfImage(prefix, source.size))
    return readElfImageFromReader(source, operation, pause, { structureBytes });
  if (prefix.subarray(0, 2).equals(Buffer.from("MZ")))
    return readPeImageFromReader(
      {
        size: source.size,
        prefix: source.prefix ?? prefix,
        readRange: source.readRange,
      },
      "mapped",
      structureBytes,
    );
  if (prefix.length >= 4) {
    const fatPrefix = readFatHeaderPrefix(prefix);
    if (fatPrefix.state === "incomplete" || fatPrefix.state === "parsed") {
      const fat = await readUniversalMachoImageFromReader(source);
      if (!fat.ok) {
        const { failure } = fat.error;
        const kind = failure.kind === "changed" ? "truncated" : failure.kind;
        const { detail, offset } = failure;
        throw new BinaryFormatFailure(kind, detail, {
          format: failure.format,
          ...(offset === undefined ? {} : { offset }),
          ...(failure.kind === "truncated" && failure.extent !== undefined
            ? { extent: failure.extent }
            : {}),
        });
      }
      if (fat.value !== null)
        throw new BinaryFormatFailure(
          "unsupported",
          "Universal/fat Mach-O containers require selecting a thin slice",
        );
    }
    if (readMachoHeaderPrefixFacts(prefix).format !== null)
      return readMachoImageFromReader(source, structureBytes);
  }
  throw unrecognizedNativeImage();
};

const unrecognizedNativeImage = (): BinaryFormatFailure =>
  new BinaryFormatFailure(
    "unrecognized",
    "Only ELF, PE, and thin Mach-O native images are supported",
  );

const readNonElfContainer = (
  bytes: Buffer,
  structureBytes?: number,
): BinaryContainer => {
  if (bytes.subarray(0, 2).equals(Buffer.from("MZ")))
    return readPeImage(bytes, "mapped", structureBytes);
  if (bytes.length >= 4) {
    const fatPrefix = readFatHeaderPrefix(bytes);
    if (fatPrefix.state === "incomplete" || fatPrefix.state === "parsed") {
      const fatHeader = readFatContainerHeader(bytes, bytes.length);
      if (fatHeader.state === "malformed")
        throw new BinaryFormatFailure("malformed", fatHeader.reason, {
          format: MACHO_FORMAT,
        });
      if (fatHeader.state === "truncated")
        throw new BinaryFormatFailure("truncated", fatHeader.reason, {
          format: MACHO_FORMAT,
          extent: fatHeader.extent,
        });
      const identity =
        fatHeader.state === "parsed"
          ? classifyFatContainerEvidence(fatHeader, bytes)
          : undefined;
      const confirmedFatMachO = identity?.state === "mach-o";
      if (confirmedFatMachO)
        throw new BinaryFormatFailure(
          "unsupported",
          "Universal/fat Mach-O containers require selecting a thin slice",
        );
    }
    if (readMachoHeaderPrefixFacts(bytes).format !== null)
      return readMachoImage(bytes, structureBytes);
  }
  throw unrecognizedNativeImage();
};
