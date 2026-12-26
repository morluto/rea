import { BinaryReader } from "./binaryContainer.js";
import type { Budget } from "./budget.js";
import {
  mediaLimit,
  reserve,
  stoppedBy,
  type SwfMediaBudgets,
} from "./swfMedia.js";
import type {
  SwfSoundBlockMetadata,
  SwfSoundStreamMetadata,
} from "./formatMetadata/swfMetadata.js";
import { err, ok, type Result } from "./result.js";
import { swfAdpcmBlock } from "./swfAdpcm.js";
import {
  hasInvalidMp3Rate,
  hasReservedSoundFormat,
  pcmWidth,
  soundEncoding,
  swfWave,
} from "./swfSound.js";

interface SoundBlock {
  readonly metadata: SwfSoundBlockMetadata;
  readonly bytes: Buffer;
}

export interface SwfStreamAudio {
  readonly blocks: readonly SoundBlock[];
  readonly joined?: {
    readonly metadata: SwfSoundStreamMetadata;
    readonly bytes: Buffer;
  };
}
type Header = ReturnType<typeof soundEncoding> &
  Pick<
    SwfSoundBlockMetadata,
    | "header_code"
    | "normalized_header_offset"
    | "sprite_id"
    | "samples_per_block"
    | "latency_seek"
  >;

const joinAdpcm = (
  blocks: readonly SoundBlock[],
  header: Header,
  media: Budget,
) => {
  if (header.sample_bits !== 16) return undefined;
  const width = 2 * header.channels;
  let samples = 0;
  const parts = [];
  for (const block of blocks) {
    const part = swfAdpcmBlock(block.bytes, header.channels);
    if (!part) return undefined;
    samples += part.frames;
    parts.push(part);
  }
  const wave = swfWave(header, samples * width, media);
  let offset = 44;
  for (const { frames, decode } of parts) {
    const end = offset + frames * width;
    decode(wave.bytes.subarray(offset, end));
    offset = end;
  }
  return { ...wave, samples };
};

const joinBlocks = (
  blocks: readonly SoundBlock[],
  header: Header,
  media: Budget,
) => {
  if (header.sound_format === 1) return joinAdpcm(blocks, header, media);
  const width = pcmWidth(header);
  if (header.sound_format !== 2 && !width) return undefined;
  let size = 0;
  let samples = 0;
  for (const block of blocks) {
    if (width && block.bytes.length % width !== 0) return undefined;
    size += block.bytes.length;
    samples += width
      ? block.bytes.length / width
      : block.metadata.sample_count!;
  }
  if (!size) return undefined;
  const wave = width ? swfWave(header, size, media) : undefined;
  if (!wave) reserve(media, size, mediaLimit);
  const bytes = wave?.bytes ?? Buffer.alloc(size);
  let offset = wave ? 44 : 0;
  for (const block of blocks) offset += block.bytes.copy(bytes, offset);
  return { bytes, rate: wave?.rate, samples };
};

export class SwfSoundStream {
  readonly blocks: SoundBlock[] = [];
  #incomplete = false;
  private constructor(private readonly header: Header) {}

  static read(
    code: 18 | 45,
    bytes: Buffer,
    offset: number,
    spriteId: number | null,
  ): Result<
    SwfSoundStream,
    "length" | "reserved-bits" | "reserved-format" | "mp3-rate"
  > {
    if (bytes.length < 4) return err("length");
    const encoding = soundEncoding(bytes[1]!);
    const mp3 = encoding.sound_format === 2;
    if (bytes.length !== (mp3 ? 6 : 4)) return err("length");
    if (bytes[0]! & 0xf0) return err("reserved-bits");
    if (hasReservedSoundFormat(encoding)) return err("reserved-format");
    if (code === 45 && hasInvalidMp3Rate(encoding)) return err("mp3-rate");
    const reader = new BinaryReader(bytes, true, "swf");
    return ok(
      new SwfSoundStream({
        ...encoding,
        header_code: code,
        normalized_header_offset: offset,
        sprite_id: spriteId,
        samples_per_block: reader.u16(2),
        latency_seek: mp3 ? reader.i16(4) : null,
      }),
    );
  }

  finish(budgets: SwfMediaBudgets): SwfStreamAudio {
    const { blocks, header } = this;
    const format = header.sound_format;
    if (
      this.#incomplete ||
      !blocks.length ||
      (format !== 0 && format !== 1 && format !== 2 && format !== 3)
    )
      return { blocks };
    let track;
    try {
      track = joinBlocks(blocks, header, budgets.output);
    } catch (cause) {
      const limits = stoppedBy(cause, budgets);
      const first = blocks[0]!;
      blocks[0] = {
        bytes: first.bytes,
        metadata: { ...first.metadata, conversion_limits: limits },
      };
      return { blocks };
    }
    if (!track) return { blocks };
    const { bytes, samples, rate } = track;
    return {
      blocks,
      joined: {
        bytes,
        metadata: {
          ...header,
          kind: "swf-sound-stream",
          sound_format: format,
          ...(rate ? { wave_rate_hz: rate } : {}),
          first_frame: blocks[0]!.metadata.frame,
          last_frame: blocks.at(-1)!.metadata.frame,
          block_count: blocks.length,
          sample_count: samples,
        },
      },
    };
  }

  addBlock(
    frame: number,
    tagOffset: number,
    payloadOffset: number,
    bytes: Buffer,
  ): "ok" | "duplicate" | "short" {
    if (this.blocks.at(-1)?.metadata.frame === frame) {
      this.#incomplete = true;
      return "duplicate";
    }
    const mp3 = this.header.sound_format === 2;
    const short = mp3 && bytes.length < 4;
    if (short) this.#incomplete = true;
    const reader = new BinaryReader(bytes, true, "swf");
    const start = mp3 && !short ? 4 : 0;
    this.blocks.push({
      metadata: {
        kind: "swf-sound-block",
        ...this.header,
        normalized_tag_offset: tagOffset,
        normalized_payload_offset: payloadOffset + start,
        frame,
        sample_count: mp3 && bytes.length >= 2 ? reader.u16(0) : null,
        seek_samples: mp3 && !short ? reader.i16(2) : null,
      },
      bytes: bytes.subarray(start),
    });
    return short ? "short" : "ok";
  }
}
