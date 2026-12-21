import {
  int16LE as i16,
  uint16LE as u16,
  uint32LE as u32,
} from "../../native/BinaryInteger.fixture.js";
import { WAVE_FORMAT_XMA2 } from "../../domain/mediaAssetFormats.js";

const fill = (length: number): Buffer =>
  Buffer.from(Array.from({ length }, (_, index) => (index * 131 + 7) & 0xff));

const i64 = (value: bigint): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64LE(value, 0);
  return bytes;
};

/** Ogg CRC as in RFC 3533 (CRC-32 of the page with the checksum field zeroed). */
const oggCrc = (page: Buffer): number => {
  let crc = 0;
  for (const byte of page) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++)
      crc =
        (crc & 0x8000_0000) !== 0
          ? ((crc << 1) ^ 0x04c1_1db7) >>> 0
          : (crc << 1) >>> 0;
  }
  return crc >>> 0;
};

export const oggPage = (
  sequence: number,
  granule: bigint,
  data: Buffer,
  flags: number,
  layout: {
    readonly segmentSizes?: readonly number[];
    readonly serial?: number;
  } = {},
): Buffer => {
  const { segmentSizes, serial = 0x1234 } = layout;
  const segments =
    segmentSizes === undefined ? [data.length] : [...segmentSizes];
  if (segments.reduce((sum, size) => sum + size, 0) !== data.length)
    throw new Error("ogg page segment sizes must cover the packet bytes");
  const page = Buffer.concat([
    Buffer.from("OggS", "latin1"),
    Buffer.from([0, flags]),
    i64(granule),
    u32(serial),
    u32(sequence),
    u32(0),
    Buffer.from([segments.length, ...segments]),
    data,
  ]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
};

export const opusHeadPacket = (
  channelCount = 2,
  mappingFamily = 0,
  mappingBytes: readonly number[] = [],
): Buffer =>
  Buffer.concat([
    Buffer.from("OpusHead", "latin1"),
    Buffer.from([1, channelCount]),
    u16(312),
    u32(48_000),
    i16(0),
    Buffer.from([mappingFamily, ...mappingBytes]),
  ]);

export const opusTagsPacket = (
  vendor: Buffer,
  comments: readonly Buffer[] = [],
): Buffer =>
  Buffer.concat([
    Buffer.from("OpusTags", "latin1"),
    u32(vendor.length),
    vendor,
    u32(comments.length),
    ...comments.flatMap((comment) => [u32(comment.length), comment]),
  ]);

export const oggOpusCommentFixture = (tags: Buffer): Buffer => {
  const pages = [oggPage(0, 0n, opusHeadPacket(), 2)];
  for (let offset = 0; offset <= tags.length; offset += 255) {
    const payload = tags.subarray(offset, offset + 255);
    const continues = payload.length === 255;
    pages.push(
      oggPage(
        pages.length,
        continues ? -1n : 0n,
        payload,
        offset === 0 ? 0 : 1,
        { segmentSizes: [payload.length] },
      ),
    );
    if (!continues) break;
  }
  pages.push(oggPage(pages.length, 960n, Buffer.from([0xf8, 0xff, 0xfe]), 4));
  return Buffer.concat(pages);
};

export const oggOpusFixture = (version = 1): Buffer => {
  const head = opusHeadPacket();
  head[8] = version;
  const tags = opusTagsPacket(Buffer.from("test", "utf8"));
  return Buffer.concat([
    oggPage(0, 0n, head, 2),
    oggPage(1, 0n, tags, 0),
    oggPage(2, 960n, Buffer.concat([Buffer.from([0xfc]), fill(60)]), 4),
  ]);
};

export const oggOpusSpannedTagsFixture = ({
  flags = 1,
  sequence = 2,
  tags = opusTagsPacket(Buffer.alloc(280, 0x41)),
} = {}): Buffer => {
  const head = opusHeadPacket();
  const firstTags = tags.subarray(0, 255);
  const restTags = tags.subarray(255);
  const audioMarker = Buffer.from([0xab, 0xcd, 0xef]);
  return Buffer.concat([
    oggPage(0, 0n, head, 2),
    oggPage(1, 0n, firstTags, 0, { segmentSizes: [255] }),
    oggPage(sequence, 0n, restTags, flags),
    oggPage(sequence + 1, 960n, audioMarker, 4),
  ]);
};

export const oggOpusManyTagsPagesFixture = (tagPages = 48): Buffer => {
  const vendor = Buffer.from("short", "utf8");
  const pagePayload = 16 * 255;
  const tags = Buffer.concat([
    opusTagsPacket(vendor),
    Buffer.alloc(tagPages * pagePayload, 0x5a),
  ]);
  const pages: Buffer[] = [oggPage(0, 0n, opusHeadPacket(), 2)];
  let sequence = 1;
  for (let offset = 0; offset < tags.length;) {
    const take = Math.min(pagePayload, tags.length - offset);
    const segmentSizes: number[] = [];
    for (let remaining = take; remaining > 0;) {
      const seg = Math.min(255, remaining);
      segmentSizes.push(seg);
      remaining -= seg;
    }
    const continued = offset > 0 ? 0x01 : 0;
    pages.push(
      oggPage(sequence, 0n, tags.subarray(offset, offset + take), continued, {
        segmentSizes,
      }),
    );
    sequence += 1;
    offset += take;
  }
  pages.push(oggPage(sequence, 960n, Buffer.from([0xab]), 4));
  return Buffer.concat(pages);
};

export const riffChunk = (id: string, payload: Buffer): Buffer =>
  Buffer.concat([Buffer.from(id, "latin1"), u32(payload.length), payload]);

export const riffWave = (chunks: readonly Buffer[]): Buffer => {
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), ...chunks]);
  return Buffer.concat([Buffer.from("RIFF", "latin1"), u32(body.length), body]);
};

export const riffXma2Fixture = (dataBytes = 4096): Buffer => {
  const fmt = Buffer.concat([
    u16(WAVE_FORMAT_XMA2),
    u16(2),
    u32(48_000),
    u32(192_000),
    u16(2048),
    u16(16),
    u16(34),
    u16(1),
    u32(3),
    u32(32_768),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
    Buffer.from([4, 1]),
    u16(1),
  ]);
  return riffWave([
    riffChunk("fmt ", fmt),
    Buffer.from("data", "latin1"),
    u32(dataBytes),
    fill(dataBytes),
  ]);
};

export interface Bink2FixtureTrack {
  readonly maxDecodedSize: number;
  readonly sampleRate: number;
  readonly flags: number;
  readonly trackId: number;
}

export const bink2Fixture = (
  frames = 10,
  options: {
    readonly revision?: string;
    readonly tracks?: readonly Bink2FixtureTrack[];
  } = {},
): Buffer => {
  const revision = options.revision ?? "j";
  const tracks = options.tracks ?? [];
  const header = Buffer.concat([
    Buffer.from(`KB2${revision}`, "latin1"),
    u32(0),
    u32(frames),
    u32(0x40),
    u32(0),
    u32(1280),
    u32(720),
    u32(30),
    u32(1),
    u32(0x0000_0010),
    u32(tracks.length),
    ...("ijk".includes(revision) ? [u32(0)] : []),
    ...tracks.map((track) => u32(track.maxDecodedSize)),
    ...tracks.map((track) =>
      Buffer.concat([u16(track.sampleRate), u16(track.flags)]),
    ),
    ...tracks.map((track) => u32(track.trackId)),
  ]);
  const table = Buffer.concat(
    Array.from({ length: frames + 1 }, (_, index) => u32(0x100 + index * 0x40)),
  );
  const payload = fill(frames * 0x40);
  const bytes = Buffer.concat([header, table, payload]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
};

export const vulkanPipelineCacheFixture = (opaqueBytes = 2000): Buffer =>
  Buffer.concat([
    u32(32),
    u32(1),
    u32(0x1002),
    u32(0x73bf),
    Buffer.from(Array.from({ length: 16 }, (_, index) => index)),
    fill(opaqueBytes),
  ]);
