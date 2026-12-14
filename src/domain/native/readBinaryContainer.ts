import {
  BinaryFormatFailure,
  hasElfMagic,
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
import { readPeImage, readPeImageFromReader, type PeImage } from "./peImage.js";
import {
  readMachoImage,
  readMachoImageFromReader,
  type MachoLoadCommandVisit,
} from "../apple/machoImage.js";
import type { ByteSource } from "../byteSource.js";

/** Preserve format-owned PE offsets for consumers that need header metadata. */
type ParsedBinaryContainer =
  | Exclude<BinaryContainer, { format: "pe" }>
  | PeImage;

/** Identify an ELF, PE, or thin Mach-O image and its file sections. */
export const readBinaryContainer = (
  bytes: Buffer,
  operation: string,
  structureBytes?: number,
  visitMacho?: (command: MachoLoadCommandVisit) => void,
): ParsedBinaryContainer =>
  hasElfMagic(bytes)
    ? readElfImage(
        bytes,
        operation,
        structureBytes === undefined ? undefined : { structureBytes },
      )
    : readNonElfContainer(bytes, structureBytes, visitMacho);

/** Read the same facts, allowing the operation to pause during ELF name decoding. */
export const readBinaryContainerCooperative = async (
  bytes: Buffer,
  operation: string,
  pause: ZstandardFramePause,
  structureBytes?: number,
): Promise<BinaryContainer> =>
  hasElfMagic(bytes)
    ? readElfImageCooperative(
        bytes,
        operation,
        pause,
        structureBytes === undefined ? undefined : { structureBytes },
      )
    : readNonElfContainer(bytes, structureBytes);

/** Stream ELF, PE, or thin Mach-O headers and sections over a range reader. */
export const readBinaryContainerFromReader = async (
  source: ByteSource,
  operation: string,
  pause: ZstandardFramePause,
  /** `max_structure_bytes` for native headers and tables. */
  structureBytes?: number,
): Promise<BinaryContainer> => {
  const probeLength = Math.min(source.size, 64);
  const prefix =
    source.prefix !== undefined && source.prefix.length >= probeLength
      ? source.prefix.subarray(0, probeLength)
      : probeLength === 0
        ? Buffer.alloc(0)
        : await source.readRange(0, probeLength);
  if (hasElfMagic(prefix))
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
        // A read short of the measured file is raised as the bytes ending
        // early; the stable-file owner re-verifies the file on any parse
        // failure and reports a changed file as changed.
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

/**
 * No ELF, PE or Mach-O magic: these readers do not recognize the bytes, so
 * another reader may own them. A recognized format in a form these readers do
 * not decode, such as a universal container, stays `unsupported`.
 */
const unrecognizedNativeImage = (): BinaryFormatFailure =>
  new BinaryFormatFailure(
    "unrecognized",
    "Only ELF, PE, and thin Mach-O native images are supported",
  );

const readNonElfContainer = (
  bytes: Buffer,
  structureBytes?: number,
  visitMacho?: (command: MachoLoadCommandVisit) => void,
): ParsedBinaryContainer => {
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
      // An invalid FAT-shaped table is not proof of a Mach-O container: JVM
      // constant-pool bytes can share both the magic and a known CPU value.
      const confirmedFatMachO = identity?.state === "mach-o";
      if (confirmedFatMachO)
        throw new BinaryFormatFailure(
          "unsupported",
          "Universal/fat Mach-O containers require selecting a thin slice",
        );
    }
    if (readMachoHeaderPrefixFacts(bytes).format !== null)
      return readMachoImage(bytes, structureBytes, visitMacho);
  }
  throw unrecognizedNativeImage();
};
