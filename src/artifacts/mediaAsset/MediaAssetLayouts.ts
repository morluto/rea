import {
  fitRegions,
  malformed,
  type AssetExtent,
  type AssetLayout,
  type AssetRead,
  type AssetRegion,
} from "../AssetLayout.js";
import type {
  Bink2Metadata,
  MediaAssetRegionMetadata,
  OggOpusMetadata,
  RiffXma2Metadata,
  VulkanPipelineCacheMetadata,
} from "../../domain/formatMetadata/mediaAssetMetadata.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import {
  decodeUtf8PreservingBomOrNull,
  isStrictUtf8,
  strictUtf8Decoder,
} from "../../domain/strictUtf8.js";
import type { MediaAssetReaderLimits } from "../../domain/artifactReaderLimits.js";
import { artifactReaderLimitFailure } from "../../resources/index.js";
import { byteToHex } from "../../kernel/byteToHex.js";
import { truncatedInput } from "../../domain/parseFailure.js";
import {
  OPUS_HEAD,
  readWaveChunkHeader,
  VK_PIPELINE_CACHE_HEADER_SIZE,
  VK_PIPELINE_CACHE_HEADER_VERSION_ONE,
  WAVE_FORMAT_XMA2,
} from "../../domain/mediaAssetFormats.js";

export type MediaAssetRegion = AssetRegion<MediaAssetRegionMetadata["role"]>;
export type MediaAssetLayout<Metadata> = AssetLayout<
  Metadata,
  MediaAssetRegion
>;

const region = (
  path: string,
  role: MediaAssetRegion["role"],
  offset: number,
  length: number,
  index = 0,
): MediaAssetRegion => ({ path, role, index, offset, length });

/**
 * Admit one more listed region against `artifact_limits.media_asset.
 * region_count`. RFC 3533 bounds neither the pages that carry the Opus
 * header packets nor RIFF the chunk count, so the walk stops here with a
 * typed refusal the caller can raise.
 */
export const admitMediaAssetRegions = (
  count: number,
  limits: MediaAssetReaderLimits,
  requiredValue?: number,
): void => {
  if (count > limits.region_count)
    throw artifactReaderLimitFailure(
      "artifact_limits.media_asset.region_count",
      limits.region_count,
      "count",
      requiredValue,
    );
};
const MAX_VENDOR_BYTES = 4096;
const XMA2_FMT_READ_BYTES = 52;
const XMA2_SEEK_ENTRY_BYTES = 4;
const XMA2WAVEFORMATEX_EXTRA_BYTES = 34;
const WAVEFORMATEX_BYTES = 18;

const OPUS_TAGS = Buffer.from("OpusTags", "latin1");
const OPUS_HEAD_BYTES = 19;
const MAX_INDEXED_OPUS_HEAD_BYTES = OPUS_HEAD_BYTES + 2 + 0xff;

/** RFC 3533 header_type bits. */
const OGG_CONTINUED_PACKET = 0x01;
const OGG_BEGINNING_OF_STREAM = 0x02;
const OGG_END_OF_STREAM = 0x04;

const OGG_CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let crc = index << 24;
  for (let bit = 0; bit < 8; bit++)
    crc = (crc & 0x8000_0000) !== 0 ? (crc << 1) ^ 0x04c1_1db7 : crc << 1;
  return crc >>> 0;
});
const OGG_CRC_ZEROED_FIELD = Buffer.alloc(4);

const oggCrc = (crc: number, bytes: Buffer): number => {
  for (const byte of bytes)
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc;
};

interface OggPageCutOff {
  readonly kind: "truncated";
  readonly requiredEnd: number;
}

/**
 * One examined Ogg page's framing metadata and the extent of the first packet
 * (or packet continuation) it carries. RFC 3533 lacing: a packet's segments
 * run until the first lacing value below 255, so one page can end one packet
 * and start others. Header reads stay inside `packetLength`, never the whole
 * page payload.
 */
interface OggPageRecord {
  readonly sequence: number;
  readonly serial: number;
  readonly headerType: number;
  readonly granule: bigint;
  readonly offset: number;
  readonly length: number;
  readonly packetOffset: number;
  readonly packetLength: number;
  readonly payload: Buffer;
  readonly crcMatches: boolean;
  readonly continues: boolean;
  /** A further lacing entry starts another packet, even when it is empty. */
  readonly startsAnotherPacket: boolean;
}

type ReadBoundedRange = (
  offset: number,
  length: number,
) => Promise<Buffer | "truncated">;

const readOggPage = async (
  readRange: ReadBoundedRange,
  at: number,
  fileSize: number,
): Promise<OggPageRecord | OggPageCutOff | "malformed"> => {
  const pageHead = await readRange(at, 27);
  if (pageHead === "truncated")
    return { kind: "truncated", requiredEnd: at + 27 };
  if (pageHead.toString("latin1", 0, 4) !== "OggS") return "malformed";
  if (pageHead[4] !== 0) return "malformed";
  const headerType = pageHead[5]!;
  const fields = new BinaryReader(pageHead, true, "ogg-opus");
  const serial = fields.u32(14);
  const sequence = fields.u32(18);
  const segments = pageHead[26]!;
  const segmentTable = await readRange(at + 27, segments);
  if (segmentTable === "truncated")
    return { kind: "truncated", requiredEnd: at + 27 + segments };
  let payloadBytes = 0;
  let firstPacketBytes = 0;
  let firstPacketEnded = false;
  let startsAnotherPacket = false;
  for (let index = 0; index < segments; index++) {
    const lacing = segmentTable[index]!;
    payloadBytes += lacing;
    if (!firstPacketEnded) {
      firstPacketBytes += lacing;
      if (lacing < 255) firstPacketEnded = true;
    } else startsAnotherPacket = true;
  }
  const headerLength = 27 + segments;
  const length = headerLength + payloadBytes;
  if (at + length > fileSize)
    return { kind: "truncated", requiredEnd: at + length };
  const payload = await readRange(at + headerLength, payloadBytes);
  if (payload === "truncated")
    return { kind: "truncated", requiredEnd: at + length };
  let crc = 0;
  for (const part of [
    pageHead.subarray(0, 22),
    OGG_CRC_ZEROED_FIELD,
    pageHead.subarray(26),
    segmentTable,
    payload,
  ])
    crc = oggCrc(crc, part);
  return {
    sequence,
    serial,
    headerType,
    granule: fields.i64(6),
    offset: at,
    length,
    packetOffset: at + headerLength,
    packetLength: firstPacketBytes,
    payload,
    crcMatches: crc === fields.u32(22),
    continues: !firstPacketEnded,
    startsAnotherPacket,
  };
};

/** RFC 7845 and RFC 8486: only these families store one index per output channel. */
const opusIndexedRouting = (
  packet: Buffer,
  packetOffset: number,
  channelCount: number,
  mappingFamily: number,
  limitations: string[],
): Pick<OggOpusMetadata, "channel_mapping_table"> => {
  // RFC 7845 sections 5.1 and 5.1.1. Preserve the declared routing even
  // when it cannot describe a usable output configuration.
  if (channelCount === 0)
    limitations.push("OpusHead declares zero output channels.");
  if (mappingFamily === 0 && channelCount > 2)
    limitations.push("OpusHead family 0 only supports mono or stereo.");
  if (mappingFamily === 1 && channelCount > 8)
    limitations.push("OpusHead family 1 supports at most eight channels.");
  if (mappingFamily === 2 || mappingFamily === 3) {
    const ambisonicChannels = Math.floor(Math.sqrt(channelCount)) ** 2;
    if (
      channelCount !== ambisonicChannels &&
      channelCount !== ambisonicChannels + 2
    )
      limitations.push(
        `OpusHead family ${String(mappingFamily)} declares ${String(channelCount)} output channels. RFC 8486 requires a square number of Ambisonic channels with an optional stereo pair.`,
      );
  }
  if (mappingFamily !== 1 && mappingFamily !== 2 && mappingFamily !== 255)
    return {};
  const mapStart = OPUS_HEAD_BYTES + 2;
  const mapEnd = mapStart + channelCount;
  if (packet.length < mapEnd)
    throw malformed(
      "ogg-opus",
      "the OpusHead packet ends before its channel mapping table is complete",
      packetOffset + packet.length,
    );
  const streams = packet[OPUS_HEAD_BYTES]!;
  const coupled = packet[OPUS_HEAD_BYTES + 1]!;
  const decoded = streams + coupled;
  const indices = [...packet.subarray(mapStart, mapEnd)];
  if (streams === 0) limitations.push("OpusHead declares zero streams.");
  if (coupled > streams)
    limitations.push("OpusHead has more coupled streams than total streams.");
  if (decoded > 255) limitations.push("OpusHead exceeds 255 decoded channels.");
  // Repeated indices are permitted and 255 denotes silence.
  const invalid = indices.findIndex(
    (index) => index !== 255 && index >= decoded,
  );
  if (invalid !== -1)
    limitations.push(
      `OpusHead output ${String(invalid)} selects index ${String(indices[invalid])} but the decoded channel count is ${String(decoded)}.`,
    );
  return {
    channel_mapping_table: {
      stream_count: streams,
      coupled_stream_count: coupled,
      output_channel_map: indices,
    },
  };
};

type OpusTagsField =
  | "vendorLength"
  | "vendor"
  | "commentCount"
  | "commentLength"
  | "comment";

const OPUS_TAGS_FIELD_NAMES: Readonly<Record<OpusTagsField, string>> = {
  vendorLength: "vendor length",
  vendor: "vendor string",
  commentCount: "comment count",
  commentLength: "comment length",
  comment: "comment",
};

const opusTagsFraming = () => {
  let field: OpusTagsField | undefined = "vendorLength";
  let remaining = 4;
  let word = 0;
  let wordBytes = 0;
  let comments = 0;
  let commentNumber = 1;
  let invalidComment: number | undefined;
  let invalidVendor = false;
  let decoder: TextDecoder | undefined;
  const validText = (part: Buffer): boolean => {
    if (decoder === undefined && remaining === 0) return isStrictUtf8(part);
    decoder ??= strictUtf8Decoder("preserve");
    try {
      decoder.decode(part, { stream: remaining !== 0 });
    } catch {
      decoder = undefined;
      return false;
    }
    if (remaining === 0) decoder = undefined;
    return true;
  };
  let vendorLength: number | undefined;
  const vendorChunks: Buffer[] = [];
  const enter = (next: OpusTagsField | undefined, length = 4): void => {
    field = next;
    remaining = length;
  };
  const finishFields = (): void => {
    while (field !== undefined && remaining === 0) {
      const value = word;
      word = 0;
      wordBytes = 0;
      if (field === "vendorLength") {
        vendorLength = value;
        enter("vendor", value);
      } else if (field === "vendor") enter("commentCount");
      else if (field === "commentCount") {
        comments = value;
        enter(comments > 0 ? "commentLength" : undefined);
      } else if (field === "commentLength") enter("comment", value);
      else {
        comments -= 1;
        commentNumber += 1;
        enter(comments > 0 ? "commentLength" : undefined);
      }
    }
  };
  return {
    feed(bytes: Buffer): void {
      let at = 0;
      while (at < bytes.length && field !== undefined) {
        const part = bytes.subarray(
          at,
          at + Math.min(remaining, bytes.length - at),
        );
        at += part.length;
        remaining -= part.length;
        if (field === "vendor") {
          if (vendorLength! <= MAX_VENDOR_BYTES)
            vendorChunks.push(Buffer.from(part));
          else invalidVendor ||= !validText(part);
        } else if (field === "comment") {
          if (invalidComment === undefined && !validText(part))
            invalidComment = commentNumber;
        } else
          for (const byte of part) {
            word += byte * 2 ** (8 * wordBytes);
            wordBytes += 1;
          }
        finishFields();
      }
    },
    missing: (): string | undefined =>
      field === undefined ? undefined : OPUS_TAGS_FIELD_NAMES[field],
    vendorLength: (): number | undefined => vendorLength,
    invalidVendor: (): boolean => invalidVendor && field !== "vendor",
    invalidComment: (): number | undefined => invalidComment,
    vendor: (): Buffer | undefined =>
      vendorLength !== undefined &&
      vendorLength <= MAX_VENDOR_BYTES &&
      field !== "vendor"
        ? Buffer.concat(vendorChunks)
        : undefined,
  };
};

export const oggOpusLayout = async (
  header: Buffer,
  fileSize: number,
  read: AssetRead,
  limits: MediaAssetReaderLimits,
): Promise<MediaAssetLayout<OggOpusMetadata>> => {
  const readRange: ReadBoundedRange = async (offset, length) => {
    if (length <= 0) return Buffer.alloc(0);
    if (offset + length > fileSize) return "truncated";
    if (offset + length <= header.length)
      return header.subarray(offset, offset + length);
    const bytes = await read(offset, length);
    return bytes.length < length ? "truncated" : bytes;
  };

  const serials: number[] = [];
  const pageSequences: number[] = [];
  let crcFailures = 0;
  let firstCrcFailureOffset = 0;
  const regions: MediaAssetRegion[] = [];
  const retainPage = (page: OggPageRecord): number => {
    const { offset, length, serial, sequence } = page;
    if (!page.crcMatches) {
      if (crcFailures === 0) firstCrcFailureOffset = offset;
      crcFailures += 1;
    }
    const index = serials.length;
    const path = `pages/${String(index)}.bin`;
    serials.push(serial);
    pageSequences.push(sequence);
    regions.push(region(path, "ogg-page", offset, length, index));
    return offset + length;
  };
  let headPage: OggPageRecord | undefined;
  let headPacket: Buffer | undefined;
  const limitations: string[] = [];
  let at = 0;
  let cutOff: OggPageCutOff | undefined;
  let lastCommentPage: OggPageRecord | undefined;
  let firstInvalidTagsGranuleOffset: number | undefined;
  let tagsComplete = false;
  const tagsFraming = opusTagsFraming();
  let otherStreamPages = 0;
  let brokenHeader = false;
  while (at < fileSize) {
    admitMediaAssetRegions(serials.length + 1, limits);
    const page = await readOggPage(readRange, at, fileSize);
    if (page === "malformed")
      throw malformed(
        "ogg-opus",
        headPage === undefined
          ? "Ogg capture pattern is missing or version is not 0"
          : "Ogg page capture pattern is missing or version is not 0",
        at,
      );
    if ("kind" in page) {
      cutOff = page;
      break;
    }
    if ((page.headerType & 0xf8) !== 0) {
      limitations.push(
        `The Ogg page at offset ${String(page.offset)} sets reserved header_type bits 0x${byteToHex(page.headerType & 0xf8)}; RFC 3533 requires them to be zero.`,
      );
      if (headPage === undefined) {
        headPage = page;
        headPacket = page.payload.subarray(
          0,
          Math.min(page.packetLength, MAX_INDEXED_OPUS_HEAD_BYTES),
        );
        at = retainPage(page);
      }
      brokenHeader = true;
      break;
    }

    if (headPage === undefined) {
      headPage = page;
      headPacket = page.payload.subarray(
        0,
        Math.min(page.packetLength, MAX_INDEXED_OPUS_HEAD_BYTES),
      );
      at = retainPage(page);
      if (page.granule !== 0n)
        limitations.push("The OpusHead granule position must be zero.");
      // A later page cannot establish the second packet if the first
      // packet is still open or another packet already began here.
      if (page.continues || page.startsAnotherPacket) {
        limitations.push(
          page.continues
            ? "OpusHead continues beyond its page; OpusTags was not located."
            : "Another packet starts on the OpusHead page; later pages were not interpreted as OpusTags.",
        );
        brokenHeader = true;
        break;
      }
      if ((page.headerType & OGG_CONTINUED_PACKET) !== 0) {
        limitations.push("OpusHead is marked as continuing a previous packet.");
        brokenHeader = true;
        break;
      }
      if ((page.headerType & OGG_END_OF_STREAM) !== 0) {
        limitations.push("The stream ends on OpusHead before OpusTags.");
        brokenHeader = true;
        break;
      }
      continue;
    }

    // RFC 3533 multiplexing: pages of other logical streams may sit between
    // the Opus stream's header pages. opusfile skips them while it waits for
    // OpusTags from the OpusHead serial; they are listed as pages here.
    if (page.serial !== headPage.serial) {
      otherStreamPages += 1;
      at = retainPage(page);
      continue;
    }

    const previous = lastCommentPage ?? headPage;
    const expectedSequence = (previous.sequence + 1) >>> 0;
    if (page.sequence !== expectedSequence) {
      limitations.push(
        `OpusTags expected Ogg page sequence ${String(expectedSequence)} but found ${String(page.sequence)} at offset ${String(page.offset)}.`,
      );
      brokenHeader = true;
      break;
    }
    if ((page.headerType & OGG_BEGINNING_OF_STREAM) !== 0) {
      limitations.push("Unexpected beginning-of-stream flag on OpusTags.");
      brokenHeader = true;
      break;
    }
    const continued = (page.headerType & OGG_CONTINUED_PACKET) !== 0;
    if (continued !== (lastCommentPage !== undefined)) {
      limitations.push(
        continued
          ? "The first OpusTags page has a continued-packet flag."
          : `The page at offset ${String(page.offset)} does not set the continued-packet flag for OpusTags.`,
      );
      brokenHeader = true;
      break;
    }
    const packetStart = lastCommentPage === undefined ? OPUS_TAGS.length : 0;
    if (
      lastCommentPage === undefined &&
      (page.packetLength < OPUS_TAGS.length ||
        !page.payload.subarray(0, OPUS_TAGS.length).equals(OPUS_TAGS))
    ) {
      // RFC 7845 section 3 requires OpusTags as the stream's second packet.
      brokenHeader = true;
      limitations.push(
        `The Opus stream's second packet, on the page at offset ${String(page.offset)}, is not OpusTags; no comment header was read.`,
      );
      break;
    }
    lastCommentPage = page;
    tagsFraming.feed(page.payload.subarray(packetStart, page.packetLength));
    at = retainPage(page);
    if (page.continues && page.granule !== -1n)
      firstInvalidTagsGranuleOffset ??= page.offset;
    if ((page.headerType & OGG_END_OF_STREAM) !== 0) {
      limitations.push(
        page.continues
          ? "The stream ends inside OpusTags; no continuation was read."
          : "The stream ends on OpusTags; later bytes are not its audio.",
      );
      brokenHeader = true;
      if (page.continues) break;
    }
    if (!page.continues) {
      if (page.granule !== 0n)
        limitations.push("The final OpusTags granule position must be zero.");
      tagsComplete = true;
      break;
    }
  }

  if (headPage === undefined) {
    if (cutOff !== undefined)
      throw truncatedInput("ogg-opus", "the first Ogg page is cut off", {
        offset: 0,
        extent: { availableBytes: fileSize, requiredBytes: cutOff.requiredEnd },
      });
    throw malformed("ogg-opus", "no Ogg pages were read", 0);
  }
  let truncated = cutOff !== undefined;
  const tagsMissing = tagsComplete ? tagsFraming.missing() : undefined;
  const lastTagsPage = tagsComplete ? lastCommentPage : undefined;
  if (firstInvalidTagsGranuleOffset !== undefined)
    limitations.push(
      `The OpusTags granule position must be -1 on pages where no packet ends. The first invalid page starts at offset ${String(firstInvalidTagsGranuleOffset)}.`,
    );
  if (lastTagsPage?.startsAnotherPacket === true)
    limitations.push(
      `The page at offset ${String(lastTagsPage.offset)} that ends OpusTags also starts another packet; RFC 7845 requires audio to begin on a fresh page.`,
    );
  if ((headPage.headerType & OGG_BEGINNING_OF_STREAM) === 0)
    limitations.push(
      "The OpusHead page does not set the beginning-of-stream flag that RFC 7845 requires.",
    );
  if (otherStreamPages > 0)
    limitations.push(
      `${String(otherStreamPages)} examined page(s) belong to other logical streams; they are listed as pages and not interpreted.`,
    );
  if (crcFailures > 0)
    limitations.push(
      `${String(crcFailures)} examined Ogg page(s) fail their RFC 3533 CRC32 check, the first at offset ${String(firstCrcFailureOffset)}; the listed page bytes do not match their stored checksum.`,
    );

  if (
    lastCommentPage !== undefined &&
    !tagsComplete &&
    !truncated &&
    at >= fileSize
  )
    truncated = true;

  if (
    headPacket === undefined ||
    headPacket.length < OPUS_HEAD_BYTES ||
    !headPacket.subarray(0, 8).equals(OPUS_HEAD)
  )
    throw malformed(
      "ogg-opus",
      "the first Ogg packet is not OpusHead",
      headPage.offset,
    );
  // RFC 7845 section 5.1 reserves the upper four version bits for incompatible changes.
  if ((headPacket[8]! & 0xf0) !== 0)
    throw malformed(
      "ogg-opus",
      "OpusHead version is not supported",
      headPage.packetOffset + 8,
    );

  const head = new BinaryReader(headPacket, true, "ogg-opus");
  const channelCount = head.u8(9);
  const preSkip = head.u16(10);
  const inputSampleRate = head.u32(12);
  const outputGain = head.i16(16);
  const mappingFamily = head.u8(18);

  let vendor: string | null = null;
  const vendorLength = tagsComplete ? tagsFraming.vendorLength() : undefined;
  const vendorBytes = tagsComplete ? tagsFraming.vendor() : undefined;
  if (
    vendorLength !== undefined &&
    vendorLength > MAX_VENDOR_BYTES &&
    tagsMissing !== OPUS_TAGS_FIELD_NAMES.vendor
  )
    limitations.push(
      `The OpusTags vendor string declares ${String(vendorLength)} bytes, above the ${String(MAX_VENDOR_BYTES)}-byte vendor fact bound; the vendor fact was omitted and its bytes stay in the comment page regions.`,
    );
  else if (vendorBytes !== undefined)
    vendor = decodeUtf8PreservingBomOrNull(vendorBytes);
  if (
    (vendorBytes !== undefined && vendor === null) ||
    (tagsComplete && tagsFraming.invalidVendor())
  )
    limitations.push(
      "The OpusTags vendor string is not valid UTF-8, which RFC 7845 requires; the vendor fact was omitted.",
    );

  const invalidComment = tagsFraming.invalidComment();
  if (invalidComment !== undefined)
    limitations.push(
      `OpusTags user comment ${String(invalidComment)} is not valid UTF-8, which RFC 7845 requires.`,
    );

  const pageEnd = at;
  let declaredEnd = pageEnd;
  // RFC 7845 requires an OpusTags packet; a file that ends before it holds
  // an incomplete header, not a complete stream.
  const endedBeforeTags =
    !truncated &&
    lastCommentPage === undefined &&
    !brokenHeader &&
    at >= fileSize;
  if (endedBeforeTags) {
    truncated = true;
    limitations.push(
      `The file ends at offset ${String(fileSize)} before the OpusTags packet RFC 7845 requires after OpusHead.`,
    );
  } else if (truncated) {
    limitations.push(
      `An Ogg page at offset ${String(at)} is cut off; later pages were not listed.`,
    );
  } else if (lastCommentPage !== undefined && !tagsComplete) {
    limitations.push(
      `OpusTags still continues at offset ${String(pageEnd)}; later bytes were not classified as audio.`,
    );
  } else if (tagsMissing !== undefined && lastTagsPage !== undefined) {
    limitations.push(
      `The OpusTags packet ends at offset ${String(lastTagsPage.packetOffset + lastTagsPage.packetLength)} before its ${tagsMissing}; later bytes were not classified as audio.`,
    );
  } else if (tagsComplete && !brokenHeader && pageEnd < fileSize) {
    const length = fileSize - pageEnd;
    const index = serials.length;
    regions.push(region("audio.bin", "ogg-page", pageEnd, length, index));
    declaredEnd = fileSize;
  }
  const fitted = fitRegions("ogg-opus", regions, fileSize, declaredEnd);
  const extent =
    truncated || tagsMissing !== undefined || fitted.extent === "truncated"
      ? "truncated"
      : fitted.extent === "trailing-bytes" ||
          (lastCommentPage !== undefined && !tagsComplete)
        ? "trailing-bytes"
        : "consistent";
  return {
    metadata: {
      kind: "ogg-opus",
      serials,
      page_sequences: pageSequences,
      channel_count: channelCount,
      pre_skip: preSkip,
      input_sample_rate: inputSampleRate,
      output_gain: outputGain,
      mapping_family: mappingFamily,
      ...opusIndexedRouting(
        headPacket,
        headPage.packetOffset,
        channelCount,
        mappingFamily,
        limitations,
      ),
      vendor,
      pages_read: serials.length,
      extent_check: extent,
    },
    regions: fitted.regions,
    limitations: [...limitations, ...fitted.limitations],
    regionsExamined:
      tagsComplete && !brokenHeader && !truncated && crcFailures === 0
        ? "complete"
        : "unknown",
  };
};

const chunkFileSuffix = (id: string): string => {
  const trimmed = id.replace(/ +$/u, "");
  return /^[A-Za-z0-9]{1,4}$/u.test(trimmed) ? trimmed : "bin";
};

const chunkLabel = (id: string): string =>
  JSON.stringify(id).slice(1, -1) || "chunk";

const xma2BlockLimitations = (
  xma2: NonNullable<RiffXma2Metadata["xma2"]>,
  dataBytes: number | undefined,
  seekBytes: number | undefined,
): string[] => {
  const limitations: string[] = [];
  if (xma2.block_count === 0) return limitations;
  if (
    dataBytes !== undefined &&
    xma2.bytes_per_block > 0 &&
    Math.ceil(dataBytes / xma2.bytes_per_block) !== xma2.block_count
  )
    limitations.push(
      `The data chunk declares ${String(dataBytes)} bytes, inconsistent with an XMA2 block count of ${String(xma2.block_count)} at ${String(xma2.bytes_per_block)} bytes per block. Only the last block may be shorter.`,
    );
  const expectedSeekBytes = xma2.block_count * XMA2_SEEK_ENTRY_BYTES;
  if (seekBytes !== undefined && seekBytes !== expectedSeekBytes)
    limitations.push(
      `The seek chunk declares ${String(seekBytes)} bytes, but an XMA2 block count of ${String(xma2.block_count)} requires ${String(expectedSeekBytes)} bytes in the seek table.`,
    );
  return limitations;
};

export const riffXma2Layout = async (
  header: Buffer,
  fileSize: number,
  read: AssetRead,
  limits: MediaAssetReaderLimits,
): Promise<MediaAssetLayout<RiffXma2Metadata>> => {
  let buffer = header;
  const ensure = async (end: number): Promise<Buffer> => {
    if (buffer.length >= end || buffer.length >= fileSize) return buffer;
    const more = await read(
      buffer.length,
      Math.min(end, fileSize) - buffer.length,
    );
    buffer = Buffer.concat([buffer, more]);
    return buffer;
  };
  const readRange = async (
    offset: number,
    length: number,
  ): Promise<Buffer | "truncated"> => {
    if (length <= 0) return Buffer.alloc(0);
    if (offset + length > fileSize) return "truncated";
    if (offset + length <= buffer.length)
      return buffer.subarray(offset, offset + length);
    if (offset < buffer.length) {
      await ensure(offset + length);
      if (buffer.length < offset + length) return "truncated";
      return buffer.subarray(offset, offset + length);
    }
    const bytes = await read(offset, length);
    return bytes.length < length ? "truncated" : bytes;
  };

  await ensure(12);
  if (buffer.length < 12)
    throw truncatedInput("riff-xma2", "RIFF header is cut off", {
      offset: 0,
      extent: {
        availableBytes: buffer.length,
        requiredBytes: 12,
      },
    });
  const root = new BinaryReader(buffer, true, "riff-xma2");
  if (buffer.toString("latin1", 0, 4) !== "RIFF")
    throw malformed("riff-xma2", "RIFF magic is missing", 0);
  const riffDeclaredSize = root.u32(4);
  if (buffer.toString("latin1", 8, 12) !== "WAVE")
    throw malformed("riff-xma2", "WAVE form type is missing", 8);

  const declaredEnd = 8 + riffDeclaredSize;
  if (fileSize < 20 && declaredEnd >= 20)
    throw truncatedInput("riff-xma2", "WAVE fmt chunk header is cut off", {
      offset: 12,
      field: "fmt chunk header",
      extent: { availableBytes: fileSize - 12, requiredBytes: 8 },
    });
  const containerEnd = Math.min(fileSize, declaredEnd);
  const chunks: RiffXma2Metadata["chunks"] = [];
  const regions: MediaAssetRegion[] = [];
  let fmt: RiffXma2Metadata["chunks"][number] | undefined;
  let laterFmt = 0;
  let dataChunks = 0;
  let dataBytes = 0;
  let seekChunks = 0;
  let seekBytes = 0;
  let at = 12;
  let incompleteFraming = declaredEnd > fileSize;
  let nonzeroPadBytes = 0;
  let firstNonzeroPadOffset: number | undefined;
  const limitations: string[] = [];
  while (at + 8 <= containerEnd) {
    admitMediaAssetRegions(chunks.length + 1, limits);
    const headerBytes = await readRange(at, 8);
    if (headerBytes === "truncated") {
      incompleteFraming = true;
      break;
    }
    const { chunk, payloadEnd, alignedEnd, hasListType } = readWaveChunkHeader(
      headerBytes,
      at,
    );
    const { id, offset: dataAt, length: size } = chunk;
    const listType =
      fmt === undefined && hasListType && dataAt + 4 <= containerEnd
        ? await readRange(dataAt, 4)
        : undefined;
    if (listType === "truncated") {
      incompleteFraming = true;
      break;
    }
    if (
      fmt === undefined &&
      (id === "data" || listType?.toString("latin1") === "wavl")
    )
      throw malformed(
        "riff-xma2",
        "WAVE audio data precedes the fmt chunk",
        at,
      );
    if (id === "fmt ") {
      if (fmt === undefined) fmt = chunk;
      else laterFmt++;
    } else if (id === "data") {
      dataChunks++;
      dataBytes = size;
    } else if (id === "seek") {
      seekChunks++;
      seekBytes = size;
    }
    chunks.push(chunk);
    if (payloadEnd > containerEnd) {
      incompleteFraming = true;
      limitations.push(
        `RIFF chunk ${chunkLabel(id)} at offset ${String(at)} declares ${String(size)} byte(s) extending past the RIFF form end at ${String(containerEnd)}; its declared range is kept in metadata but omitted from extractable regions.`,
      );
      break;
    }
    const index = regions.length;
    const path = `chunks/${String(index)}.${chunkFileSuffix(id)}`;
    regions.push(region(path, "riff-chunk", dataAt, size, index));
    if (alignedEnd > containerEnd) {
      limitations.push(
        `RIFF chunk ${chunkLabel(id)} at offset ${String(at)} has an odd size and ends at the RIFF form end ${String(containerEnd)} without its pad byte.`,
      );
      at = payloadEnd;
      break;
    }
    if ((size & 1) === 1) {
      const pad = await readRange(payloadEnd, 1);
      if (pad === "truncated") {
        incompleteFraming = true;
        break;
      }
      if (pad[0] !== 0) {
        nonzeroPadBytes++;
        firstNonzeroPadOffset ??= payloadEnd;
      }
    }
    at = alignedEnd;
  }
  if (nonzeroPadBytes > 0) {
    limitations.push(
      `${String(nonzeroPadBytes)} nonzero RIFF chunk alignment pad byte(s), first at offset ${String(firstNonzeroPadOffset)}, were not exposed as entries.`,
    );
  }
  if (at < containerEnd && at + 8 > containerEnd) {
    incompleteFraming = true;
    limitations.push(
      `A partial RIFF chunk header remains at offset ${String(at)} before the RIFF form end at ${String(declaredEnd)}; framing is incomplete.`,
    );
  }

  if (fmt === undefined)
    throw malformed("riff-xma2", "WAVE fmt chunk is missing", 12);
  if (laterFmt > 0)
    limitations.push(
      `${String(laterFmt)} further fmt chunk(s) follow the first; only the first was interpreted.`,
    );
  const fmtRead = Math.min(fmt.length, XMA2_FMT_READ_BYTES);
  const fmtCutOff = () =>
    truncatedInput("riff-xma2", "WAVE fmt chunk is cut off", {
      offset: fmt.offset,
      extent: {
        availableBytes: Math.max(0, fileSize - fmt.offset),
        requiredBytes: fmtRead,
      },
    });
  if (fmt.offset + fmtRead > fileSize) throw fmtCutOff();
  if (fmt.offset + fmtRead > declaredEnd)
    throw malformed(
      "riff-xma2",
      "WAVE fmt chunk extends past the declared RIFF form end",
      fmt.offset,
    );
  const fmtBytes = await readRange(fmt.offset, fmtRead);
  if (fmtBytes === "truncated") throw fmtCutOff();
  if (fmtBytes.length < 16)
    throw malformed(
      "riff-xma2",
      "WAVE fmt chunk is shorter than 16 bytes",
      fmt.offset,
    );
  const fmtFields = new BinaryReader(fmtBytes, true, "riff-xma2");
  const formatTag = fmtFields.u16(0);
  if (formatTag !== WAVE_FORMAT_XMA2)
    throw malformed(
      "riff-xma2",
      `WAVE fmt tag is 0x${formatTag.toString(16)}, not 0x166`,
      fmt.offset,
    );
  const channels = fmtFields.u16(2);
  const samplesPerSec = fmtFields.u32(4);
  const avgBytesPerSec = fmtFields.u32(8);
  const blockAlign = fmtFields.u16(12);
  const bitsPerSample = fmtFields.u16(14);
  const extraBytes = fmtRead >= WAVEFORMATEX_BYTES ? fmtFields.u16(16) : null;
  const extraBytesAvailable = fmt.length - WAVEFORMATEX_BYTES;
  if (extraBytes !== null && extraBytes > extraBytesAvailable) {
    incompleteFraming = true;
    limitations.push(
      `RIFF fmt cbSize declares ${String(extraBytes)} extra bytes. The chunk holds ${String(extraBytesAvailable)} extra bytes.`,
    );
  }
  const hasXma2Fields =
    fmtRead >= XMA2_FMT_READ_BYTES &&
    extraBytes !== null &&
    extraBytes >= XMA2WAVEFORMATEX_EXTRA_BYTES;
  if (!hasXma2Fields)
    limitations.push(
      `The fmt chunk declares tag 0x166 but holds ${String(fmt.length)} byte(s), not the ${String(XMA2_FMT_READ_BYTES)}-byte XMA2WAVEFORMATEX; the XMA2 fields were not read.`,
    );
  const xma2 = hasXma2Fields
    ? {
        num_streams: fmtFields.u16(18),
        channel_mask: fmtFields.u32(20),
        samples_encoded: fmtFields.u32(24),
        bytes_per_block: fmtFields.u32(28),
        play_begin: fmtFields.u32(32),
        play_length: fmtFields.u32(36),
        loop_begin: fmtFields.u32(40),
        loop_length: fmtFields.u32(44),
        loop_count: fmtFields.u8(48),
        encoder_version: fmtFields.u8(49),
        block_count: fmtFields.u16(50),
      }
    : null;

  const blockLimitations =
    !incompleteFraming && laterFmt === 0 && xma2 !== null
      ? xma2BlockLimitations(
          xma2,
          dataChunks === 1 ? dataBytes : undefined,
          seekChunks === 1 ? seekBytes : undefined,
        )
      : [];
  limitations.push(...blockLimitations);

  // Keep the original fmt fields and byte coverage independent of whether
  // the declared stream geometry and playback interval are usable.
  if (channels === 0) limitations.push("WAVE fmt declares zero channels.");
  if (samplesPerSec === 0)
    limitations.push("WAVE fmt declares a zero sample rate.");
  if (xma2 !== null) {
    const streams = xma2.num_streams;
    if (streams === 0) limitations.push("XMA2 declares zero streams.");
    else if (channels < streams || channels > 2 * streams)
      limitations.push(
        `XMA2 declares ${String(channels)} channels across ${String(streams)} streams, each carrying one or two channels.`,
      );
    if (xma2.play_begin > xma2.samples_encoded)
      limitations.push("XMA2 playback starts beyond the encoded samples.");
    else if (xma2.play_begin + xma2.play_length > xma2.samples_encoded)
      limitations.push("XMA2 playback ends beyond the encoded samples.");
  }

  const fitted = fitRegions("riff-xma2", regions, fileSize, declaredEnd);
  const allLimitations = [...limitations, ...fitted.limitations];
  const extent: AssetExtent = incompleteFraming ? "truncated" : fitted.extent;

  return {
    metadata: {
      kind: "riff-xma2",
      riff_declared_size: riffDeclaredSize,
      chunks,
      format_tag: formatTag,
      channels,
      samples_per_sec: samplesPerSec,
      avg_bytes_per_sec: avgBytesPerSec,
      block_align: blockAlign,
      bits_per_sample: bitsPerSample,
      fmt_extra_bytes: extraBytes,
      xma2,
      extent_check: extent,
    },
    regions: fitted.regions,
    limitations: allLimitations,
    regionsExamined:
      incompleteFraming || nonzeroPadBytes > 0 || blockLimitations.length > 0
        ? "unknown"
        : "complete",
  };
};

const BINK2_FIXED_HEADER_BYTES = 44;
const BINK2_KNOWN_REVISIONS = new Set("adfghijk");
const BINK2_EXTRA_WORD_REVISIONS = new Set("ijk");
const BINK_MAX_AUDIO_TRACKS = 256;
const BINK2_UNSETTLED_VIDEO_FLAGS = 0x0000_0004 | 0x0001_0000;

const bink2FrameLimitations = (
  header: Pick<
    Bink2Metadata,
    | "frame_count"
    | "width"
    | "height"
    | "fps_numerator"
    | "fps_denominator"
    | "largest_frame_size"
  >,
  declaredEnd: number,
  frameBytes: number | undefined,
): string[] => {
  const limitations: string[] = [];
  if (header.frame_count === 0)
    limitations.push("Bink 2 declares zero frames.");
  if (header.width === 0 || header.height === 0)
    limitations.push(
      `Bink 2 declares frame dimensions of ${String(header.width)} by ${String(header.height)}. Both dimensions must be nonzero.`,
    );
  if (header.fps_numerator === 0 || header.fps_denominator === 0)
    limitations.push(
      `Bink 2 declares frame rate ${String(header.fps_numerator)}/${String(header.fps_denominator)}. Both terms must be nonzero.`,
    );
  if (header.largest_frame_size > declaredEnd)
    limitations.push(
      `Bink 2 declares a largest frame of ${String(header.largest_frame_size)} bytes, exceeding the declared file size of ${String(declaredEnd)} bytes.`,
    );
  else if (frameBytes !== undefined && header.largest_frame_size > frameBytes)
    limitations.push(
      `Bink 2 declares a largest frame of ${String(header.largest_frame_size)} bytes, exceeding the ${String(frameBytes)} bytes of declared frame data after the offset table.`,
    );
  return limitations;
};

export const bink2Layout = (
  header: Buffer,
  fileSize: number,
): MediaAssetLayout<Bink2Metadata> => {
  const cutOff = (requiredBytes: number, what: string) =>
    truncatedInput("bink2", what, {
      offset: 0,
      extent: { availableBytes: header.length, requiredBytes },
    });
  if (header.length < BINK2_FIXED_HEADER_BYTES)
    throw cutOff(BINK2_FIXED_HEADER_BYTES, "Bink 2 header is cut off");
  if (header.toString("latin1", 0, 3) !== "KB2")
    throw malformed("bink2", "Bink 2 magic is missing", 0);
  const fields = new BinaryReader(header, true, "bink2");
  const revision = fields.u8(3);
  const revisionChar =
    revision >= 0x20 && revision <= 0x7e ? String.fromCharCode(revision) : null;
  const declaredSizeField = fields.u32(4);
  const frameCount = fields.u32(8);
  const largestFrameSize = fields.u32(12);
  const width = fields.u32(20);
  const height = fields.u32(24);
  const fpsNumerator = fields.u32(28);
  const fpsDenominator = fields.u32(32);
  const videoFlags = fields.u32(36);
  const audioTrackCount = fields.u32(40);
  if (audioTrackCount > BINK_MAX_AUDIO_TRACKS)
    throw malformed(
      "bink2",
      `Bink header declares ${String(audioTrackCount)} audio tracks; Bink demuxers accept at most ${String(BINK_MAX_AUDIO_TRACKS)}`,
      40,
    );
  const declaredEnd = declaredSizeField + 8;
  const known =
    revisionChar !== null && BINK2_KNOWN_REVISIONS.has(revisionChar);
  const unplaced = !known
    ? `Bink 2 revision byte 0x${byteToHex(revision)} is not a revision FFmpeg's Bink demuxer reads; the audio track and frame-offset tables after offset ${String(BINK2_FIXED_HEADER_BYTES)} were not located.`
    : (videoFlags & BINK2_UNSETTLED_VIDEO_FLAGS) !== 0
      ? `Bink 2 video flags 0x${videoFlags.toString(16)} set a bit after which reference readers disagree about further header words; the audio track and frame-offset tables after offset ${String(BINK2_FIXED_HEADER_BYTES)} were not located.`
      : undefined;
  const metadataBase = {
    kind: "bink2" as const,
    revision,
    revision_char: revisionChar,
    frame_count: frameCount,
    largest_frame_size: largestFrameSize,
    width,
    height,
    fps_numerator: fpsNumerator,
    fps_denominator: fpsDenominator,
    video_flags: videoFlags,
    audio_track_count: audioTrackCount,
    declared_size_field: declaredSizeField,
  };
  const tracksOffset =
    BINK2_FIXED_HEADER_BYTES +
    (revisionChar !== null && BINK2_EXTRA_WORD_REVISIONS.has(revisionChar)
      ? 4
      : 0);
  const tracksEnd = tracksOffset + 12 * audioTrackCount;
  const tableOffset = tracksEnd;
  const tableBytes = (frameCount + 1) * 4;
  const framesOffset = tableOffset + tableBytes;
  const frameBytes = declaredEnd - framesOffset;
  const tableBeyondDeclaredEnd = frameBytes < 0;
  const frameLimitations = bink2FrameLimitations(
    metadataBase,
    declaredEnd,
    unplaced === undefined && !tableBeyondDeclaredEnd ? frameBytes : undefined,
  );
  if (unplaced !== undefined || tracksEnd > declaredEnd) {
    const fitted = fitRegions("bink2", [], fileSize, declaredEnd);
    return {
      metadata: {
        ...metadataBase,
        audio_tracks: null,
        frame_offset_table_offset: null,
        frame_offset_table_bytes: null,
        extent_check:
          unplaced === undefined && fitted.extent === "consistent"
            ? "truncated"
            : fitted.extent,
      },
      regions: [],
      limitations: [
        unplaced ??
          `Bink 2 audio track tables end at offset ${String(tracksEnd)} but the file declares only ${String(declaredEnd)} bytes; the audio track tables, frame-offset table and frames were not listed.`,
        ...frameLimitations,
        ...fitted.limitations.filter(
          (line) => !line.includes("follow the last declared"),
        ),
      ],
      regionsExamined: "unknown",
    };
  }
  if (header.length < tracksEnd)
    throw cutOff(tracksEnd, "Bink 2 audio track tables are cut off");
  const audioTracks = Array.from({ length: audioTrackCount }, (_, index) => {
    const pair = tracksOffset + 4 * audioTrackCount + 4 * index;
    return {
      max_decoded_size: fields.u32(tracksOffset + 4 * index),
      sample_rate: fields.u16(pair),
      flags: fields.u16(pair + 2),
      track_id: fields.u32(tracksOffset + 8 * audioTrackCount + 4 * index),
    };
  });
  const regions = [
    region("frame-offsets.bin", "frame-offset-table", tableOffset, tableBytes),
  ];
  if (frameBytes > 0)
    regions.push(region("frames.bin", "frames", framesOffset, frameBytes));
  const fitted = fitRegions("bink2", regions, fileSize, declaredEnd);
  return {
    metadata: {
      ...metadataBase,
      audio_tracks: audioTracks,
      frame_offset_table_offset: tableOffset,
      frame_offset_table_bytes: tableBytes,
      extent_check: fitted.extent,
    },
    regions: tableBeyondDeclaredEnd ? [] : fitted.regions,
    limitations: tableBeyondDeclaredEnd
      ? [
          `Bink 2 header tables end at offset ${String(framesOffset)} but the file declares only ${String(declaredEnd)} bytes; the frame-offset table and frames were not listed.`,
          ...frameLimitations,
          ...fitted.limitations.filter(
            (line) =>
              !line.includes("follow the last declared") &&
              !line.includes("was not listed"),
          ),
        ]
      : [...frameLimitations, ...fitted.limitations],
    regionsExamined:
      tableBeyondDeclaredEnd || frameLimitations.length > 0
        ? "unknown"
        : "complete",
  };
};

export const vulkanPipelineCacheLayout = (
  header: Buffer,
  fileSize: number,
): MediaAssetLayout<VulkanPipelineCacheMetadata> => {
  if (header.length < VK_PIPELINE_CACHE_HEADER_SIZE)
    throw truncatedInput(
      "vulkan-pipeline-cache",
      "Vulkan pipeline cache header is cut off",
      {
        offset: 0,
        extent: {
          availableBytes: header.length,
          requiredBytes: VK_PIPELINE_CACHE_HEADER_SIZE,
        },
      },
    );
  const fields = new BinaryReader(header, true, "vulkan-pipeline-cache");
  const headerSize = fields.u32(0);
  const headerVersion = fields.u32(4);
  if (headerSize !== VK_PIPELINE_CACHE_HEADER_SIZE)
    throw malformed(
      "vulkan-pipeline-cache",
      `headerSize is ${String(headerSize)}, not 32`,
      0,
    );
  if (headerVersion !== VK_PIPELINE_CACHE_HEADER_VERSION_ONE)
    throw malformed(
      "vulkan-pipeline-cache",
      `headerVersion is ${String(headerVersion)}, not VK_PIPELINE_CACHE_HEADER_VERSION_ONE`,
      4,
    );
  const vendorId = fields.u32(8);
  const deviceId = fields.u32(12);
  const uuid = header.subarray(16, 32).toString("hex");
  const opaqueOffset = headerSize;
  const opaqueBytes = Math.max(0, fileSize - opaqueOffset);
  const regions = [region("header.bin", "header", 0, headerSize)];
  if (opaqueBytes > 0)
    regions.push(
      region("opaque.bin", "opaque-body", opaqueOffset, opaqueBytes),
    );
  const fitted = fitRegions(
    "vulkan-pipeline-cache",
    regions,
    fileSize,
    fileSize,
  );
  return {
    metadata: {
      kind: "vulkan-pipeline-cache",
      header_size: headerSize,
      header_version: headerVersion,
      vendor_id: vendorId,
      device_id: deviceId,
      pipeline_cache_uuid: uuid,
      opaque_offset: opaqueOffset,
      opaque_bytes: opaqueBytes,
      extent_check: fitted.extent,
    },
    regions: fitted.regions,
    limitations: fitted.limitations,
    regionsExamined: "complete",
  };
};
