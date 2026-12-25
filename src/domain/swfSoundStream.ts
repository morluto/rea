import { BinaryReader } from "./binaryContainer.js";
import type { SwfSoundBlockMetadata } from "./formatMetadata/swfMetadata.js";
import { soundEncoding } from "./swfSound.js";

interface SoundBlock {
  readonly metadata: SwfSoundBlockMetadata;
  readonly bytes: Buffer;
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

  addBlock(
    frame: number,
    tagOffset: number,
    payloadOffset: number,
    bytes: Buffer,
  ): "ok" | "duplicate" | "short" {
    if (this.blocks.at(-1)?.metadata.frame === frame) return "duplicate";
    const mp3 = this.header.sound_format === 2;
    const short = mp3 && bytes.length < 4;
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
