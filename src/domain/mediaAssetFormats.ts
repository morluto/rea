import { matchesMagic, readUint16At, readUint32At } from "./binaryContainer.js";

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
export const BINK2_MAGIC = Buffer.from("KB2", "latin1");
export const WAVE_FORMAT_XMA2 = 0x166;
export const VK_PIPELINE_CACHE_HEADER_VERSION_ONE = 1;
export const VK_PIPELINE_CACHE_HEADER_SIZE = 32;

export const hasOggOpusHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  if (!matchesMagic(prefix, OGG_CAPTURE)) return false;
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
export const hasRiffXma2Header = (prefix: Uint8Array): boolean => {
  if (!matchesMagic(prefix, RIFF_MAGIC)) return false;
  if (prefix.length < RIFF_XMA2_SIGNATURE_BYTES) return false;
  if (!matchesMagic(prefix.subarray(8), WAVE_MAGIC)) return false;
  if (
    prefix[12] !== 0x66 ||
    prefix[13] !== 0x6d ||
    prefix[14] !== 0x74 ||
    prefix[15] !== 0x20
  )
    return false;
  if (readUint32At(prefix, 16, true) < 16) return false;
  return readUint16At(prefix, 20, true) === WAVE_FORMAT_XMA2;
};

export const hasBink2Header = (prefix: Uint8Array): boolean => {
  const revision = prefix[3];
  return (
    matchesMagic(prefix, BINK2_MAGIC) &&
    (revision === undefined || (revision >= 0x61 && revision <= 0x7a))
  );
};

export const hasVulkanPipelineCacheHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= 8 &&
  readUint32At(prefix, 0, true) === VK_PIPELINE_CACHE_HEADER_SIZE &&
  readUint32At(prefix, 4, true) === VK_PIPELINE_CACHE_HEADER_VERSION_ONE;
