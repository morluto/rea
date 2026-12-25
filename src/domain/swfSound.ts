import { BinaryReader } from "./binaryContainer.js";
import type { SwfSoundMetadata } from "./formatMetadata/swfMetadata.js";

export interface SwfSound {
  readonly metadata: SwfSoundMetadata;
  readonly bytes: Buffer;
}

export const readSwfSound = (
  bytes: Buffer,
  tagOffset: number,
  payloadOffset: number,
): SwfSound | undefined => {
  if (bytes.length < 7) return undefined;
  const reader = new BinaryReader(bytes, true, "swf");
  const id = reader.u16(0);
  const flags = bytes[2]!;
  const format = flags >> 4;
  const start = format === 2 ? 9 : 7;
  if (!id || start > bytes.length) return undefined;
  return {
    metadata: {
      kind: "swf-sound",
      character_id: id,
      normalized_tag_offset: tagOffset,
      normalized_payload_offset: payloadOffset + start,
      sound_format: format,
      rate_code: (flags >> 2) & 3,
      sample_bits: flags & 2 ? 16 : 8,
      channels: flags & 1 ? 2 : 1,
      sample_count: reader.u32(3),
      seek_samples: format === 2 ? reader.i16(7) : null,
    },
    bytes: bytes.subarray(start),
  };
};
