import { swfAdpcm } from "./swfAdpcm.js";
import {
  mediaLimit,
  reserve,
  stoppedBy,
  type SwfMediaBudgets,
} from "./swfMedia.js";
import { BinaryReader } from "./binaryContainer.js";
import type { SwfSoundMetadata } from "./formatMetadata/swfMetadata.js";

export interface SwfSound {
  readonly metadata: SwfSoundMetadata;
  readonly bytes: Buffer;
}

export const soundEncoding = (flags: number) =>
  ({
    sound_format: flags >> 4,
    rate_code: (flags >> 2) & 3,
    sample_bits: flags & 2 ? 16 : 8,
    channels: flags & 1 ? 2 : 1,
  }) as const;

export const readSwfSound = (
  bytes: Buffer,
  tagOffset: number,
  payloadOffset: number,
): SwfSound | undefined => {
  if (bytes.length < 7) return undefined;
  const reader = new BinaryReader(bytes, true, "swf");
  const id = reader.u16(0);
  const encoding = soundEncoding(bytes[2]!);
  const format = encoding.sound_format;
  const start = format === 2 ? 9 : 7;
  if (!id || start > bytes.length) return undefined;
  return {
    metadata: {
      kind: "swf-sound",
      character_id: id,
      normalized_tag_offset: tagOffset,
      normalized_payload_offset: payloadOffset + start,
      ...encoding,
      sample_count: reader.u32(3),
      seek_samples: format === 2 ? reader.i16(7) : null,
    },
    bytes: bytes.subarray(start),
  };
};

const rates = [5512, 11025, 22050, 44100] as const;

export const exportSwfSound = (
  sound: SwfSound,
  budgets: SwfMediaBudgets,
): SwfSound => {
  const { metadata, bytes } = sound;
  const {
    sound_format: format,
    channels,
    sample_bits: bits,
    sample_count: frames,
  } = metadata;
  const adpcm =
    format === 1 && bits === 16 ? swfAdpcm(bytes, frames, channels) : undefined;
  if (!adpcm && format !== 3 && !(format === 0 && bits === 8)) return sound;
  const width = (bits / 8) * channels;
  const dataBytes = frames * width;
  if (!adpcm && dataBytes !== bytes.length) return sound;
  const rate = rates[metadata.rate_code]!;
  const length = 44 + dataBytes + (dataBytes % 2);
  try {
    reserve(budgets.output, length, mediaLimit);
  } catch (cause) {
    return {
      bytes,
      metadata: { ...metadata, conversion_limits: stoppedBy(cause, budgets) },
    };
  }

  const wave = Buffer.alloc(length);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(channels, 22);
  wave.writeUInt32LE(rate, 24);
  wave.writeUInt32LE(width * rate, 28);
  wave.writeUInt16LE(width, 32);
  wave.writeUInt16LE(bits, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(dataBytes, 40);
  if (adpcm) adpcm(wave.subarray(44));
  else bytes.copy(wave, 44);
  return { metadata: { ...metadata, wave_rate_hz: rate }, bytes: wave };
};
