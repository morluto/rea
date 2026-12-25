import { BinaryReader } from "./binaryContainer.js";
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
import { soundEncoding } from "./swfSound.js";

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

export class SwfSoundStream {
  readonly blocks: SoundBlock[] = [];
  #incomplete = false;
  private constructor(private readonly header: Header) {}

  static read(
    code: 18 | 45,
    bytes: Buffer,
    offset: number,
    spriteId: number | null,
  ) {
    if (bytes.length < 4) return undefined;
    const encoding = soundEncoding(bytes[1]!);
    const mp3 = encoding.sound_format === 2;
    if (bytes.length !== (mp3 ? 6 : 4)) return undefined;
    const reader = new BinaryReader(bytes, true, "swf");
    return new SwfSoundStream({
      ...encoding,
      header_code: code,
      normalized_header_offset: offset,
      sprite_id: spriteId,
      samples_per_block: reader.u16(2),
      latency_seek: mp3 ? reader.i16(4) : null,
    });
  }

  finish(budgets: SwfMediaBudgets): SwfStreamAudio {
    const { blocks, header } = this;
    if (
      this.#incomplete ||
      header.sound_format !== 2 ||
      header.latency_seek === null ||
      !blocks.length
    )
      return { blocks };
    let size = 0;
    let samples = 0;
    for (const block of blocks) {
      size += block.bytes.length;
      samples += block.metadata.sample_count!;
    }
    if (!size) return { blocks };
    try {
      reserve(budgets.output, size, mediaLimit);
    } catch (cause) {
      const limits = stoppedBy(cause, budgets);
      const first = blocks[0]!;
      blocks[0] = {
        bytes: first.bytes,
        metadata: { ...first.metadata, conversion_limits: limits },
      };
      return { blocks };
    }
    const bytes = Buffer.alloc(size);
    let offset = 0;
    for (const block of blocks) offset += block.bytes.copy(bytes, offset);
    return {
      blocks,
      joined: {
        bytes,
        metadata: {
          ...header,
          kind: "swf-sound-stream",
          sound_format: 2,
          latency_seek: header.latency_seek,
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
