import { err, ok, type Result } from "./result.js";
import { swfAdpcm } from "./swfAdpcm.js";
import type { Budget } from "./budget.js";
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

export const hasReservedSoundFormat = ({ sound_format }: Encoding) =>
  sound_format > 6 && sound_format !== 11;

export const hasInvalidMp3Rate = (encoding: Encoding) =>
  encoding.sound_format === 2 && encoding.rate_code === 0;

export const readSwfSound = (
  bytes: Buffer,
  tagOffset: number,
  payloadOffset: number,
): Result<SwfSound, string> => {
  if (bytes.length < 7) return err("SWF DefineSound has an incomplete header.");
  const reader = new BinaryReader(bytes, true, "swf");
  const id = reader.u16(0);
  if (id === 0) return err("SWF DefineSound uses reserved character ID 0.");
  const encoding = soundEncoding(bytes[2]!);
  const format = encoding.sound_format;
  if (hasReservedSoundFormat(encoding))
    return err(`SWF DefineSound uses reserved sound format ${format}.`);
  const start = format === 2 ? 9 : 7;
  if (start > bytes.length)
    return err("SWF DefineSound has an incomplete MP3 seek offset.");
  if (hasInvalidMp3Rate(encoding))
    return err("SWF DefineSound cannot select the 5.5 kHz rate for MP3.");
  return ok({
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
  });
};

const rates = [5512, 11025, 22050, 44100] as const;

type Encoding = ReturnType<typeof soundEncoding>;

export const pcmWidth = (encoding: Encoding) => {
  const { sound_format: format, sample_bits: bits, channels } = encoding;
  return format === 3 || (format === 0 && bits === 8)
    ? (bits / 8) * channels
    : undefined;
};

export const swfWave = (
  encoding: Encoding,
  dataBytes: number,
  allowance: Budget,
) => {
  const { sample_bits: bits, channels } = encoding;
  const width = (bits / 8) * channels;
  const rate = rates[encoding.rate_code]!;
  const length = 44 + dataBytes + (dataBytes % 2);
  reserve(allowance, length, mediaLimit);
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
  return { bytes: wave, rate };
};

export const exportSwfSound = (
  sound: SwfSound,
  budgets: SwfMediaBudgets,
): SwfSound => {
  const { metadata, bytes } = sound;
  const {
    sound_format: format,
    sample_bits: bits,
    channels,
    sample_count: frames,
  } = metadata;
  const decoder =
    format === 1 && bits === 16 ? swfAdpcm(bytes, frames, channels) : undefined;
  const width = decoder ? 2 * channels : pcmWidth(metadata);
  if (!width || (!decoder && frames * width !== bytes.length)) return sound;
  let wave;
  try {
    wave = swfWave(metadata, frames * width, budgets.output);
  } catch (cause) {
    return {
      bytes,
      metadata: { ...metadata, conversion_limits: stoppedBy(cause, budgets) },
    };
  }
  if (decoder) decoder(wave.bytes.subarray(44));
  else bytes.copy(wave.bytes, 44);
  return {
    metadata: { ...metadata, wave_rate_hz: wave.rate },
    bytes: wave.bytes,
  };
};
