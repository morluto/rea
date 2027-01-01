import { matchesMagic, readUint32At } from "./binaryContainer.js";
import { hasRiffXma2Filename } from "./artifactNameSelection.js";

/**
 * Leading signatures of media and GPU-cache containers with public headers:
 *
 * - Ogg Opus: RFC 3533 pages whose first packet is RFC 7845 OpusHead.
 * - RIFF WAVE with fmt tag 0x166 (XMA2WAVEFORMATEX).
 * - Bink 2: `KB2` plus a revision byte.
 * - Vulkan pipeline cache: `VK_PIPELINE_CACHE_HEADER_VERSION_ONE`.
 */
export const OGG_CAPTURE = Buffer.from("OggS", "latin1");
export const OPUS_HEAD = Buffer.from("OpusHead", "latin1");
export const RIFF_MAGIC = Buffer.from("RIFF", "latin1");
export const WAVE_MAGIC = Buffer.from("WAVE", "latin1");
const RIFF_FMT_MAGIC = Buffer.from("fmt ", "latin1");
export const BINK2_MAGIC = Buffer.from("KB2", "latin1");
export const WAVE_FORMAT_XMA2 = 0x166;
const XMA2_TAG_BYTES = Uint8Array.of(
  WAVE_FORMAT_XMA2 & 0xff,
  WAVE_FORMAT_XMA2 >>> 8,
);
export const VK_PIPELINE_CACHE_HEADER_VERSION_ONE = 1;
export const VK_PIPELINE_CACHE_HEADER_SIZE = 32;

const matchesAvailable = (
  bytes: Uint8Array,
  offset: number,
  expected: Uint8Array,
): boolean =>
  bytes
    .subarray(offset, offset + expected.length)
    .every((byte, index) => byte === expected[index]);

export const hasOggOpusHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  const endsInsideCaptureMagic =
    prefix.length > 0 &&
    prefix.length === fileSize &&
    prefix.length < OGG_CAPTURE.length &&
    OGG_CAPTURE.subarray(0, prefix.length).every(
      (byte, index) => prefix[index] === byte,
    );
  if (!matchesMagic(prefix, OGG_CAPTURE) && !endsInsideCaptureMagic)
    return false;
  const atFileEnd = prefix.length >= fileSize;
  const version = prefix[4];
  if (version !== undefined && version !== 0) return false;
  const segments = prefix[26];
  if (segments === undefined) return atFileEnd;

  const dataAt = 27 + segments;
  let packetSize = 0;
  for (const size of prefix.subarray(27, dataAt)) {
    packetSize += size;
    if (size < 255) {
      if (packetSize < OPUS_HEAD.length) return false;
      break;
    }
  }
  if (prefix.length < dataAt) return atFileEnd;
  if (packetSize < OPUS_HEAD.length) return false;
  const identifier = prefix.subarray(dataAt, dataAt + OPUS_HEAD.length);
  return (
    (identifier.length === OPUS_HEAD.length || atFileEnd) &&
    matchesMagic(OPUS_HEAD, identifier)
  );
};

const RIFF_XMA2_SIGNATURE_BYTES = 22;
const hasRiffWavePrefix = (prefix: Uint8Array): boolean =>
  matchesMagic(prefix, RIFF_MAGIC) && matchesAvailable(prefix, 8, WAVE_MAGIC);

export const readWaveChunkHeader = (header: Buffer, at: number) => {
  const id = header.toString("latin1", 0, 4);
  const length = readUint32At(header, 4, true);
  const offset = at + 8;
  const payloadEnd = offset + length;
  return {
    chunk: { id, offset, length },
    payloadEnd,
    alignedEnd: payloadEnd + (length & 1),
    hasListType: id === "LIST" && length >= 4,
  };
};

export const hasRiffXma2Header = (prefix: Uint8Array): boolean => {
  if (prefix.length < RIFF_XMA2_SIGNATURE_BYTES || !hasRiffWavePrefix(prefix))
    return false;
  const end = Math.min(prefix.length, 8 + readUint32At(prefix, 4, true));
  const bytes = Buffer.from(prefix.buffer, prefix.byteOffset, end);
  for (let at = 12; at + 10 <= end;) {
    const { chunk, alignedEnd, hasListType } = readWaveChunkHeader(
      bytes.subarray(at, at + 8),
      at,
    );
    if (
      chunk.id === "data" ||
      (hasListType &&
        bytes.toString("latin1", chunk.offset, chunk.offset + 4) === "wavl")
    )
      return false;
    if (chunk.id === "fmt ")
      return (
        chunk.length >= 16 &&
        matchesAvailable(bytes, chunk.offset, XMA2_TAG_BYTES)
      );
    at = alignedEnd;
  }
  return false;
};

export const isTruncatedRiffXma2Selection = (
  selectedPath: string,
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  hasRiffXma2Filename(selectedPath) &&
  fileSize === prefix.length &&
  fileSize < RIFF_XMA2_SIGNATURE_BYTES &&
  hasRiffWavePrefix(prefix) &&
  matchesAvailable(prefix, 12, RIFF_FMT_MAGIC) &&
  (prefix.length < 20 || readUint32At(prefix, 16, true) >= 16) &&
  matchesAvailable(prefix, 20, XMA2_TAG_BYTES);

export const hasBink2Header = (prefix: Uint8Array): boolean => {
  const revision = prefix[3];
  return (
    matchesMagic(prefix, BINK2_MAGIC) &&
    (revision === undefined || (revision >= 0x61 && revision <= 0x7a))
  );
};

const VK_PIPELINE_CACHE_SIGNATURE = Uint8Array.of(
  VK_PIPELINE_CACHE_HEADER_SIZE,
  0,
  0,
  0,
  VK_PIPELINE_CACHE_HEADER_VERSION_ONE,
  0,
  0,
  0,
);

export const hasVulkanPipelineCacheHeader = (prefix: Uint8Array): boolean =>
  matchesMagic(prefix, VK_PIPELINE_CACHE_SIGNATURE);

export const hasTruncatedVulkanPipelineCacheMagic = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  fileSize === VK_PIPELINE_CACHE_SIGNATURE.length - 1 &&
  prefix.length === fileSize &&
  matchesMagic(prefix, VK_PIPELINE_CACHE_SIGNATURE.subarray(0, fileSize));
