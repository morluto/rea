import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { nodeCodecResult } from "../kernel/nodeCodecResult.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";

import type {
  SwfBinaryDataMetadata,
  SwfMetadata,
  SwfScriptMetadata,
} from "./formatMetadata/swfMetadata.js";
import {
  createBufferedRegionDecoder,
  type RegionDecodeFailure,
  type RegionDecoder,
} from "./firmware/regionDecoder.js";
import { artifactExpansionBudgetBytes } from "./artifactExpansionBudget.js";
import { BinaryReader } from "./binaryContainer.js";
import { inspectAbc } from "./swfAbc.js";
import { readAmfPacket } from "./swfAmf.js";
import { inferAvm1 } from "./swfActionSource.js";
import { exportSwfLossless, type SwfLosslessRecord } from "./swfLossless.js";
import { exportSwfOpacity } from "./swfOpacity.js";
import { readJpegTables } from "./swfJpeg.js";
import {
  readSwfImage,
  type SwfImage,
  type SwfImageRecord,
  type SwfJpegTables,
} from "./swfImage.js";
import { readClipActions } from "./swfClipActions.js";
import {
  exportSwfShape,
  type SwfShape,
  type SwfShapeRecord,
} from "./swfShape.js";
import { exportSwfSound, readSwfSound, type SwfSound } from "./swfSound.js";
import { morphSvg } from "./swfMorphShape.js";
import { SwfSoundStream, type SwfStreamAudio } from "./swfSoundStream.js";
import { readButton } from "./swfButton.js";
import { addHandlerHeader } from "./swfHandlerHeader.js";
import { Budget } from "./budget.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import type {
  ArtifactReaderLimitParameter,
  SwfReaderLimits,
} from "./artifactReaderLimits.js";
import { err, ok, type Result } from "./result.js";
import { appendToMapList } from "./appendToMapList.js";
import { swfSignature, truncatedSwfSignature } from "./swfSignature.js";

const HEADER_BYTES = 8;
const BINARY_DATA_HEADER_BYTES = 6;
const END = 0;
const SHOW_FRAME = 1;
const DEFINE_SOUND = 14;
const SOUND_STREAM_HEAD = 18;
const SOUND_STREAM_BLOCK = 19;
const SOUND_STREAM_HEAD_2 = 45;
const DEFINE_SPRITE = 39;
const FILE_ATTRIBUTES = 69;
const SYMBOL_CLASS = 76;
const DEFINE_BINARY_DATA = 87;

const streamHeaderLimitations = {
  length: "An SWF sound stream header has an invalid length and was skipped.",
  "reserved-bits":
    "An SWF sound stream header has nonzero reserved bits and was skipped.",
  "reserved-format":
    "An SWF sound stream header uses a reserved compression format and was skipped.",
  "mp3-rate":
    "An SWF SoundStreamHead2 header selects the invalid 5.5 kHz rate for MP3 and was skipped.",
};

interface SwfScript {
  readonly metadata: SwfScriptMetadata;
  readonly bytes: Uint8Array;
}

interface SwfBinaryData {
  readonly metadata: SwfBinaryDataMetadata;
  readonly bytes: Uint8Array;
}

export interface SwfMovie {
  readonly metadata: SwfMetadata;
  readonly binaryData: readonly SwfBinaryData[];
  readonly scripts: readonly SwfScript[];
  readonly sounds: readonly SwfSound[];
  readonly images: readonly SwfImage[];
  readonly shapes: readonly SwfShape[];
  readonly morphs: readonly (readonly SwfShape[])[];
  readonly soundStreams: readonly SwfStreamAudio[];
  readonly streamLimitations: readonly string[];
  readonly trailing: { readonly offset: number; readonly bytes: number };
}

type SwfResult<T> = Result<T, RegionDecodeFailure>;

interface SwfLzmaBody {
  readonly lzma: Buffer;
  readonly expected: number;
  complete(body: Buffer): SwfResult<SwfMovie>;
}

const malformed = (message: string) =>
  err({ kind: "malformed", message } as const);
const truncated = (
  message: string,
  availableBytes: number,
  requiredBytes: number,
) =>
  err({
    kind: "truncated",
    message,
    extent: { availableBytes, requiredBytes },
  } as const);

const shortBody = (message: string, body: Buffer, required: number) =>
  truncated(message, body.length + HEADER_BYTES, required + HEADER_BYTES);

const limit = (
  parameter: ArtifactReaderLimitParameter,
  size: { readonly effective: number; readonly required?: number },
  boundary: NonNullable<RegionDecodeFailure["boundary"]>,
  unit: "bytes" | "count" = "bytes",
) =>
  err({
    kind: "limit",
    message: "SWF reached its artifact admission.",
    readerLimit: { parameter, ...size, unit },
    boundary,
  } as const);

const movieSizeLimit = (
  effective: number,
  required: number,
  boundary: "file-size" | "memory",
) =>
  limit("artifact_limits.swf.movie_bytes", { effective, required }, boundary);

export const createSwfDecoder = (
  fileBytes: number,
  limits: SwfReaderLimits,
  expandedBytes = artifactExpansionBudgetBytes(fileBytes),
): SwfResult<RegionDecoder<SwfMovie | SwfLzmaBody>> => {
  if (fileBytes > limits.movie_bytes)
    return movieSizeLimit(limits.movie_bytes, fileBytes, "file-size");
  return ok(
    createBufferedRegionDecoder(fileBytes, (bytes) =>
      parseMovie(
        Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        limits,
        expandedBytes,
      ),
    ),
  );
};

const decodeBody = (
  source: Buffer,
  signature: "FWS" | "CWS",
  size: number,
): SwfResult<{ readonly body: Buffer; readonly sourceEnd: number }> => {
  if (signature === "FWS") {
    if (source.length < size)
      return truncated(
        "FWS body ends before the declared file length.",
        source.length,
        size,
      );
    return ok({ body: source.subarray(HEADER_BYTES, size), sourceEnd: size });
  }

  const input = source.subarray(HEADER_BYTES);
  const expected = size - HEADER_BYTES;
  let decoded: { readonly buffer: Buffer; readonly consumedBytes: number };
  try {
    decoded = nodeCodecResult(
      inflateSync(input, { info: true, maxOutputLength: expected }),
    );
  } catch (cause) {
    if (systemCodeFromError(cause) === "Z_BUF_ERROR")
      return err({
        kind: "truncated",
        message: "CWS zlib stream is truncated.",
      } as const);
    return malformed(
      "CWS zlib stream is invalid or expands past the declared file length.",
    );
  }
  return ok({
    body: decoded.buffer,
    sourceEnd: HEADER_BYTES + decoded.consumedBytes,
  });
};

const readStage = (body: Buffer, width: number): SwfMetadata["stage_twips"] => {
  let bit = 5;
  const coordinate = (): number => {
    let raw = 0;
    for (let i = 0; i < width; i += 1, bit += 1)
      raw = raw * 2 + ((body[bit >> 3]! >> (7 - (bit & 7))) & 1);
    const range = 2 ** width;
    return raw >= range / 2 ? raw - range : raw;
  };
  return {
    x_min: coordinate(),
    x_max: coordinate(),
    y_min: coordinate(),
    y_max: coordinate(),
  };
};

const isLosslessImage = (
  image: SwfImageRecord | SwfLosslessRecord,
): image is SwfLosslessRecord => image.code === 20 || image.code === 36;

class SwfTags {
  readonly scripts: SwfScript[] = [];
  readonly sounds = new Map<number, SwfSound>();
  readonly images: (SwfImageRecord | SwfLosslessRecord)[] = [];
  jpegTables: SwfJpegTables = "missing";
  readonly shapes: SwfShapeRecord[] = [];
  readonly morphs: SwfShapeRecord[] = [];
  readonly soundStreams: SwfSoundStream[] = [];
  readonly streamLimitations = new Set<string>();
  readonly counts = new Uint32Array(1024);
  readonly binary = new Map<
    number,
    { tagOffset: number; payloadOffset: number; bytes: Buffer }
  >();
  readonly #symbols = new Map<number, string[]>();
  readonly #symbolBytes: Budget;
  readonly #sourceBytes: Budget;
  actionScript3: boolean | null = null;

  constructor(
    private readonly limits: SwfReaderLimits,
    private readonly version: number,
  ) {
    this.#sourceBytes = new Budget(limits.symbol_bytes);
    this.#symbolBytes = new Budget(limits.symbol_bytes);
  }

  read(
    code: number,
    tagOffset: number,
    payloadOffset: number,
    bytes: Buffer,
    timeline: NonNullable<SwfScriptMetadata["timeline"]>,
  ): SwfResult<void> {
    if (code === 12 || code === 59 || code === 72 || code === 82)
      return this.#readScript(code, tagOffset, payloadOffset, bytes, {
        timeline,
      });
    if (code === 26 || code === 70 || code === 94) {
      const result = readClipActions(
        code,
        new BinaryReader(bytes, true, "swf"),
        this.version,
        (start, end, clip) =>
          this.#readScript(
            code,
            tagOffset,
            payloadOffset + start,
            bytes.subarray(start, end),
            { timeline, clip },
          ).ok,
      );
      if (result === "malformed")
        return malformed("SWF clip action records have invalid bounds.");
      if (result === "limited") return this.#scriptLimit();
      return ok(undefined);
    }
    if (timeline.sprite_id !== null) return ok(undefined);
    switch (code) {
      case 7:
      case 34: {
        const result = readButton(
          code,
          new BinaryReader(bytes, true, "swf"),
          (start, end, button) =>
            this.#readScript(
              code,
              tagOffset,
              payloadOffset + start,
              bytes.subarray(start, end),
              { button },
            ).ok,
        );
        if (result === "malformed")
          return malformed("SWF button action records have invalid bounds.");
        if (result === "limited") return this.#scriptLimit();
        break;
      }
      case FILE_ATTRIBUTES:
        if (bytes.length !== 4 || this.actionScript3 !== null)
          return malformed(
            "SWF has an invalid or repeated FileAttributes tag.",
          );
        this.actionScript3 =
          (new BinaryReader(bytes, true, "swf").u32(0) & 0x08) !== 0;
        break;
      case 8:
        this.jpegTables =
          this.jpegTables === "missing"
            ? (readJpegTables(bytes, this.version) ?? "malformed")
            : "malformed";
        break;
      case 6:
      case 20:
      case 21:
      case 35:
      case 36:
      case 90:
        this.images.push({
          code,
          bytes,
          tagOffset: HEADER_BYTES + tagOffset,
          payloadOffset: HEADER_BYTES + payloadOffset,
        });
        break;
      case 2:
      case 22:
      case 32:
      case 83:
      case 46:
      case 84:
        (code === 46 || code === 84 ? this.morphs : this.shapes).push({
          code,
          tagOffset: HEADER_BYTES + tagOffset,
          payloadOffset: HEADER_BYTES + payloadOffset,
          bytes,
        });
        break;
      case DEFINE_SOUND: {
        const sound = readSwfSound(
          bytes,
          HEADER_BYTES + tagOffset,
          HEADER_BYTES + payloadOffset,
        );
        if (!sound.ok) return malformed(sound.error);
        const id = sound.value.metadata.character_id;
        if (this.sounds.has(id))
          return malformed("SWF DefineSound repeats a character ID.");
        this.sounds.set(id, sound.value);
        break;
      }
      case DEFINE_BINARY_DATA: {
        if (bytes.length < BINARY_DATA_HEADER_BYTES)
          return malformed("SWF DefineBinaryData has an incomplete header.");
        const reader = new BinaryReader(bytes, true, "swf");
        const id = reader.u16(0);
        if (id === 0 || this.binary.has(id) || reader.u32(2) !== 0)
          return malformed(
            "SWF DefineBinaryData has a reserved or repeated character ID or a nonzero reserved field.",
          );
        if (this.binary.size === this.limits.binary_data_count)
          return limit(
            "artifact_limits.swf.binary_data_count",
            { effective: this.limits.binary_data_count },
            "capacity",
            "count",
          );
        this.binary.set(id, {
          tagOffset,
          payloadOffset: payloadOffset + BINARY_DATA_HEADER_BYTES,
          bytes: bytes.subarray(BINARY_DATA_HEADER_BYTES),
        });
        break;
      }
      case SYMBOL_CLASS:
        return this.#readSymbols(bytes);
    }
    return ok(undefined);
  }

  #scriptLimit() {
    return limit(
      "artifact_limits.swf.tag_count",
      { effective: this.limits.tag_count },
      "capacity",
      "count",
    );
  }

  #readScript(
    code: SwfScriptMetadata["tag_code"],
    tagOffset: number,
    payloadOffset: number,
    bytes: Buffer,
    context: Pick<SwfScriptMetadata, "button" | "timeline" | "clip">,
  ): SwfResult<void> {
    if (this.scripts.length === this.limits.tag_count)
      return this.#scriptLimit();
    const reader = new BinaryReader(bytes, true, "swf");
    let headerBytes = 0;
    let name: string | null = null;
    if (code === 59) {
      if (bytes.length < 2)
        return malformed("SWF DoInitAction has no sprite ID.");
      headerBytes = 2;
    } else if (code === 82) {
      const end = bytes.indexOf(0, 4);
      if (end < 0)
        return malformed("SWF DoABC requires flags and a terminated name.");
      if (!this.#symbolBytes.tryCharge(end - 4))
        return limit(
          "artifact_limits.swf.symbol_bytes",
          { effective: this.#symbolBytes.maximum },
          "memory",
        );
      name = decodeUtf8PreservingBomOrNull(bytes.subarray(4, end));
      if (name === null) return malformed("SWF DoABC name is not UTF-8.");
      headerBytes = end + 1;
    }
    const payload = bytes.subarray(headerBytes);
    this.scripts.push({
      metadata: {
        kind: "swf-script",
        tag_code: code,
        button: null,
        timeline: null,
        ...context,
        normalized_tag_offset: HEADER_BYTES + tagOffset,
        normalized_payload_offset: HEADER_BYTES + payloadOffset + headerBytes,
        init_sprite_id: code === 59 ? reader.u16(0) : null,
        abc_flags: code === 82 ? reader.u32(0) : null,
        abc_name: name,
        abc:
          code === 72 || code === 82
            ? inspectAbc(payload, this.#sourceBytes)
            : null,
        reconstruction:
          code !== 72 && code !== 82
            ? inferAvm1(payload, this.version, this.#sourceBytes)
            : null,
      },
      bytes: payload,
    });
    return ok(undefined);
  }

  #readSymbols(bytes: Buffer): SwfResult<void> {
    if (bytes.length < 2)
      return malformed("SWF SymbolClass has no symbol count.");
    if (!this.#symbolBytes.tryCharge(bytes.length))
      return limit(
        "artifact_limits.swf.symbol_bytes",
        { effective: this.#symbolBytes.maximum },
        "memory",
      );
    const reader = new BinaryReader(bytes, true, "swf");
    const count = reader.u16(0);
    let offset = 2;
    for (let i = 0; i < count; i += 1) {
      if (bytes.length - offset < 3)
        return malformed("SWF SymbolClass ends before its declared symbols.");
      const id = reader.u16(offset);
      offset += 2;
      const end = bytes.indexOf(0, offset);
      if (end === -1)
        return malformed("SWF SymbolClass name has no terminator.");
      const name = decodeUtf8PreservingBomOrNull(bytes.subarray(offset, end));
      if (name === null) return malformed("SWF SymbolClass name is not UTF-8.");
      appendToMapList(this.#symbols, id, name);
      offset = end + 1;
    }
    return offset === bytes.length
      ? ok(undefined)
      : malformed("SWF SymbolClass has bytes after its declared symbols.");
  }

  addHandlerHeaders(): void {
    for (const { metadata } of this.scripts)
      addHandlerHeader(metadata, this.version, this.#sourceBytes);
  }

  binaryData(): SwfBinaryData[] {
    const packetBytes = new Budget(this.limits.symbol_bytes);
    return Array.from(
      this.binary,
      ([id, { tagOffset, payloadOffset, bytes }]) => ({
        metadata: {
          kind: "swf-binary-data",
          character_id: id,
          symbol_names: this.#symbols.get(id) ?? [],
          normalized_tag_offset: HEADER_BYTES + tagOffset,
          normalized_payload_offset: HEADER_BYTES + payloadOffset,
          nested_swf_signature: swfSignature(bytes) ?? null,
          ...readAmfPacket(bytes, packetBytes),
        },
        bytes,
      }),
    );
  }
}

const readTags = (
  reader: BinaryReader,
  start: number,
  version: number,
  limits: SwfReaderLimits,
): SwfResult<SwfTags> => {
  const body = reader.bytes;
  const tags = new SwfTags(limits, version);
  const tagBudget = new Budget(limits.tag_count);
  const scan = (
    offset: number,
    stop: number,
    spriteId: number | null,
  ): SwfResult<void> => {
    const exceeds = (message: string, required: number) =>
      spriteId === null
        ? shortBody(message, body, required)
        : malformed("SWF control tag crosses its DefineSprite boundary.");
    let frame = 1;
    let stream: SwfSoundStream | undefined;
    while (offset < stop) {
      if (!tagBudget.tryCharge(1))
        return limit(
          "artifact_limits.swf.tag_count",
          { effective: limits.tag_count },
          "capacity",
          "count",
        );
      const tagOffset = offset;
      if (stop - offset < 2)
        return exceeds("SWF tag header ends early.", offset + 2);
      const header = reader.u16(offset);
      offset += 2;
      const code = header >> 6;
      let length = header & 0x3f;
      if (length === 0x3f) {
        if (stop - offset < 4)
          return exceeds("SWF long tag header ends early.", offset + 4);
        length = reader.i32(offset);
        offset += 4;
        if (length < 0)
          return malformed("SWF long tag has a negative payload length.");
      }
      const end = offset + length;
      if (end > stop) return exceeds("SWF tag payload ends early.", end);
      if (spriteId === null) tags.counts[code]! += 1;
      if (code === END)
        return length === 0 && end === stop
          ? ok(undefined)
          : malformed("SWF End must be empty and finish its tag stream.");
      if (code === SOUND_STREAM_HEAD || code === SOUND_STREAM_HEAD_2) {
        const header = SwfSoundStream.read(
          code,
          body.subarray(offset, end),
          HEADER_BYTES + tagOffset,
          spriteId,
        );
        if (header.ok) {
          stream = header.value;
          tags.soundStreams.push(stream);
        } else {
          stream = undefined;
          tags.streamLimitations.add(streamHeaderLimitations[header.error]);
        }
      } else if (code === SOUND_STREAM_BLOCK) {
        const block = stream?.addBlock(
          frame,
          HEADER_BYTES + tagOffset,
          HEADER_BYTES + offset,
          body.subarray(offset, end),
        );
        if (block === undefined)
          tags.streamLimitations.add(
            "An SWF sound block without a readable header on its timeline was skipped.",
          );
        else if (block === "duplicate")
          tags.streamLimitations.add(
            "An additional SWF sound block in the same stream and frame was skipped.",
          );
        else if (block === "short")
          tags.streamLimitations.add(
            "An SWF MP3 block has an incomplete sample or seek count. Its full payload is exposed as stored.",
          );
      } else if (code === DEFINE_SPRITE) {
        if (spriteId !== null)
          return malformed(
            "SWF DefineSprite cannot contain another definition.",
          );
        if (length < 4 || reader.u16(offset) === 0)
          return malformed(
            "SWF DefineSprite requires a character ID and frame count.",
          );
        const nested = scan(offset + 4, end, reader.u16(offset));
        if (!nested.ok) return nested;
      } else if (code === SHOW_FRAME) {
        if (length !== 0) return malformed("SWF ShowFrame tag has a payload.");
        frame++;
      } else {
        const read = tags.read(
          code,
          tagOffset,
          offset,
          body.subarray(offset, end),
          { sprite_id: spriteId, frame },
        );
        if (!read.ok) return read;
      }
      offset = end;
    }
    return malformed("SWF tag stream has no End tag.");
  };
  const result = scan(start, body.length, null);
  if (!result.ok) return result;
  tags.addHandlerHeaders();
  return ok(tags);
};

const parseMovie = (
  source: Buffer,
  limits: SwfReaderLimits,
  expandedBytes: number,
): SwfResult<SwfMovie | SwfLzmaBody> => {
  const signature = swfSignature(source) ?? truncatedSwfSignature(source);
  if (signature === undefined) return malformed("SWF signature is missing.");
  if (source.length < HEADER_BYTES)
    return truncated(
      "SWF file header ends early.",
      source.length,
      HEADER_BYTES,
    );
  const version = source[3]!;
  const size = new BinaryReader(source, true, "swf").u32(4);
  if (
    version === 0 ||
    (signature === "CWS" && version < 6) ||
    (signature === "ZWS" && version < 13) ||
    size < HEADER_BYTES + 7
  )
    return malformed("SWF version or declared file length is invalid.");
  if (size > limits.movie_bytes)
    return movieSizeLimit(limits.movie_bytes, size, "memory");
  const expected = size - HEADER_BYTES;
  if (signature !== "FWS" && expected > expandedBytes)
    return limit(
      "artifact_limits.expanded_bytes",
      { effective: expandedBytes, required: expected },
      "memory",
    );
  const complete = (body: Buffer, sourceEnd: number) => {
    const movie = readMovie(
      source,
      signature,
      version,
      size,
      body,
      sourceEnd,
      limits,
      expandedBytes,
    );
    return !movie.ok &&
      movie.error.kind === "truncated" &&
      sourceEnd < source.length
      ? malformed("SWF content runs past its declared file length.")
      : movie;
  };
  if (signature === "ZWS") {
    const lengthEnd = HEADER_BYTES + 4;
    if (source.length < lengthEnd)
      return truncated(
        "ZWS compressed length ends early.",
        source.length,
        lengthEnd,
      );
    const compressed = new BinaryReader(source, true, "swf").u32(HEADER_BYTES);
    const required = lengthEnd + 5 + compressed;
    if (source.length < required)
      return truncated("ZWS LZMA block ends early.", source.length, required);
    if (source.length > required)
      return malformed("ZWS has bytes after its declared LZMA block.");
    return ok({
      lzma: source.subarray(lengthEnd),
      expected,
      complete: (body) => complete(body, required),
    });
  }
  const decoded = decodeBody(source, signature, size);
  return decoded.ok
    ? complete(decoded.value.body, decoded.value.sourceEnd)
    : decoded;
};

const readMovie = (
  source: Buffer,
  signature: SwfMetadata["signature"],
  version: number,
  size: number,
  body: Buffer,
  sourceEnd: number,
  limits: SwfReaderLimits,
  expandedBytes: number,
): SwfResult<SwfMovie> => {
  if (body.length !== size - HEADER_BYTES)
    return malformed(
      "SWF decoded body does not match the declared file length.",
    );
  const width = body[0]! >> 3;
  const stageBytes = Math.ceil((5 + 4 * width) / 8);
  const firstTag = stageBytes + 4;
  if (firstTag > body.length)
    return shortBody("SWF stage or frame header ends early.", body, firstTag);
  const reader = new BinaryReader(body, true, "swf");
  const tags = readTags(reader, firstTag, version, limits);
  if (!tags.ok) return tags;
  const frameRate = reader.u16(stageBytes);
  const inflatedBytes = signature === "FWS" ? 0 : body.length;
  const media = new Budget(
    Math.min(limits.movie_bytes, expandedBytes - inflatedBytes),
  );
  const mediaBudgets = {
    work: new Budget(limits.tag_count),
    output: media,
    movieBytes: limits.movie_bytes,
    expandedBytes,
    inflatedBytes,
  };
  const normalizedSha = createHash("sha256")
    .update("FWS")
    .update(source.subarray(3, HEADER_BYTES))
    .update(body)
    .digest("hex");
  return ok({
    metadata: {
      kind: "swf",
      signature,
      version,
      normalized_bytes: size,
      normalized_sha256: normalizedSha,
      stage_twips: readStage(body, width),
      frame_rate_raw: frameRate,
      frame_rate: frameRate / 256,
      frame_count: reader.u16(stageBytes + 2),
      action_script_3: tags.value.actionScript3,
      top_level_tag_counts: Array.from(tags.value.counts).flatMap(
        (count, code) => (count === 0 ? [] : [{ code, count }]),
      ),
    },
    binaryData: tags.value.binaryData(),
    scripts: tags.value.scripts,
    streamLimitations: [...tags.value.streamLimitations],
    sounds: Array.from(tags.value.sounds.values(), (sound) =>
      exportSwfSound(sound, mediaBudgets),
    ),
    soundStreams: tags.value.soundStreams.map((stream) =>
      stream.finish(mediaBudgets),
    ),
    images: tags.value.images.map((image) =>
      isLosslessImage(image)
        ? exportSwfLossless(image, mediaBudgets)
        : exportSwfOpacity(
            readSwfImage(image, version, tags.value.jpegTables, mediaBudgets),
            mediaBudgets,
          ),
    ),
    shapes: tags.value.shapes.flatMap((tag) =>
      exportSwfShape(tag, mediaBudgets),
    ),
    morphs: tags.value.morphs.map((tag) =>
      exportSwfShape(tag, mediaBudgets, morphSvg),
    ),
    trailing: { offset: sourceEnd, bytes: source.length - sourceEnd },
  });
};
