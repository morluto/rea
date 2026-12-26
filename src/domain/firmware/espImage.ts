import { createHash, type Hash } from "node:crypto";
import { byteToHex } from "../../kernel/byteToHex.js";

import type {
  Esp8266ImageMetadata,
  EspImageMetadata,
} from "../formatMetadata/firmwareMetadata.js";
import { err, ok, type Result } from "../result.js";
import {
  deriveEsp8266Image,
  deriveEspImage,
  type EspImage,
  type EspImageObservations,
  type ObservedSegmentHeader,
} from "./espImageFacts.js";
import { espChipForId } from "./espChips.js";
import {
  ESP_APP_DESC_BYTES,
  ESP_FLASH_SECTOR_BYTES,
  ESP_IMAGE_DIGEST_BYTES,
  ESP_IMAGE_SEGMENT_HEADER_BYTES,
  espImageHeaderChipId,
  firstUnerased,
  offsetText,
  u32,
} from "./espImageStructures.js";

export const ESP_IMAGE_MAGIC = 0xe9;
export const ESP_IMAGE_HEADER_BYTES = 24;
export const ESP8266_IMAGE_HEADER_BYTES = 8;
export const ESP_IMAGE_MAX_SEGMENTS = 16;
const ESP8266_V2_MAGIC = 0xea;
const CHECKSUM_SEED = 0xef;
const SPI_SPEEDS = new Set([0x0, 0x1, 0x2, 0xf]);
const LAST_SPI_MODE = 5;
const ESP8266_LOAD_REGIONS = [
  [0x3ffe_8000, 0x4000_0000],
  [0x4010_0000, 0x4011_0000],
  [0x4020_0000, 0x4030_0000],
] as const;

const ESP8266_UNNAMED =
  "ESP8266 images share the 0xE9 magic with ESP32-family images, and their 8-byte header does not name the chip";

export const ESP8266_REFUSAL = `REA reads an ESP8266 image only when the caller names the chip: ${ESP8266_UNNAMED}. To read this file as one, use open_binary with format esp8266-image, or inspect-artifact or extract-artifact with --target-format esp8266-image.`;

export const ESP8266_REGION_REFUSAL = `The region begins with an ESP8266 image header, which REA reads only when the caller names the chip: ${ESP8266_UNNAMED}. To read it, extract the region with extract_artifact or extract-artifact, then open the extracted file with open_binary format esp8266-image, or inspect-artifact --target-format esp8266-image.`;

export type EspImageRecognition = "esp-image" | "esp8266";

export type EspImageFailure =
  | {
      readonly kind: "malformed" | "unsupported";
      readonly message: string;
    }
  | {
      readonly kind: "truncated";
      readonly message: string;
      readonly extent: {
        readonly availableBytes: number;
        readonly requiredBytes: number;
      };
    };

export interface EspImageDecoder<
  Metadata extends EspImageMetadata | Esp8266ImageMetadata = EspImageMetadata,
> {
  write(chunk: Uint8Array): void;
  readonly satisfied: boolean;
  finish(): Result<EspImage<Metadata>, EspImageFailure>;
}

const alignUp = (value: number, alignment: number): number =>
  Math.ceil(value / alignment) * alignment;

const recognizeHeader = (
  prefix: Uint8Array,
  fileSize: number,
): EspImageRecognition | undefined => {
  if (!Number.isSafeInteger(fileSize) || prefix[0] !== ESP_IMAGE_MAGIC)
    return undefined;
  const count = prefix[1] ?? 0;
  if (count > ESP_IMAGE_MAX_SEGMENTS) return undefined;
  const held = Math.min(prefix.length, fileSize);
  const firstEsp8266SegmentEnd =
    ESP8266_IMAGE_HEADER_BYTES + ESP_IMAGE_SEGMENT_HEADER_BYTES;
  if (count > 0 && held >= firstEsp8266SegmentEnd) {
    const firstLoad = u32(prefix, 8);
    if (
      ESP8266_LOAD_REGIONS.some(
        ([low, high]) => firstLoad >= low && firstLoad < high,
      ) &&
      u32(prefix, 12) % 4 === 0
    )
      return "esp8266";
  }
  if (
    held < firstEsp8266SegmentEnd ||
    (prefix[2] ?? 0) > LAST_SPI_MODE ||
    !SPI_SPEEDS.has((prefix[3] ?? 0) & 0x0f)
  )
    return undefined;
  if (fileSize < ESP_IMAGE_HEADER_BYTES)
    return espChipForId(espImageHeaderChipId(prefix)) === undefined
      ? undefined
      : "esp-image";
  return held < ESP_IMAGE_HEADER_BYTES || (prefix[23] ?? 0) > 1
    ? undefined
    : "esp-image";
};

export const recognizeEspImage = (
  prefix: Uint8Array,
  fileSize: number,
): EspImageRecognition | undefined => {
  const recognized = recognizeHeader(prefix, fileSize);
  const firstHeaderEnd =
    ESP_IMAGE_HEADER_BYTES + ESP_IMAGE_SEGMENT_HEADER_BYTES;
  if (recognized !== "esp-image") return recognized;
  if (prefix[1] === 0) return undefined;
  if (fileSize < firstHeaderEnd) return recognized;
  if (prefix.length < firstHeaderEnd) return undefined;
  return u32(prefix, 28) % 4 === 0 ? "esp-image" : undefined;
};

const incompleteHeader = (
  header: Uint8Array,
  availableBytes: number,
  requiredBytes: number,
  label: string,
): EspImageFailure => {
  const message = `${label} header needs ${String(requiredBytes)} bytes; the file holds ${String(availableBytes)}`;
  return availableBytes > 0 && header[0] === ESP_IMAGE_MAGIC
    ? { kind: "truncated", message, extent: { availableBytes, requiredBytes } }
    : { kind: "malformed", message };
};

export const admitEsp8266ImageHeader = (
  header: Uint8Array,
  fileSize: number,
): Result<null, EspImageFailure> => {
  const held = Math.min(header.length, fileSize);
  if (held < ESP8266_IMAGE_HEADER_BYTES)
    return err(
      incompleteHeader(
        header,
        held,
        ESP8266_IMAGE_HEADER_BYTES,
        "ESP8266 image",
      ),
    );
  if (header[0] === ESP8266_V2_MAGIC)
    return err({
      kind: "unsupported",
      message:
        "ESP8266 v2 images (magic 0xea), which second-stage bootloaders load, are not supported; REA reads ESP8266 images with magic 0xe9, esptool's v1 layout",
    });
  if (header[0] !== ESP_IMAGE_MAGIC)
    return err({
      kind: "malformed",
      message: `ESP8266 image header needs magic 0xe9; the file begins with 0x${byteToHex(header[0] ?? 0)}`,
    });
  const count = header[1] ?? 0;
  if (count > ESP_IMAGE_MAX_SEGMENTS)
    return err({
      kind: "malformed",
      message: `ESP8266 image header declares ${String(count)} segments; esptool accepts at most ${String(ESP_IMAGE_MAX_SEGMENTS)}`,
    });
  return ok(null);
};

interface EspImageLayout<
  Metadata extends EspImageMetadata | Esp8266ImageMetadata,
> {
  readonly label: string;
  readonly headerBytes: number;
  readonly admitHeader: (
    header: Uint8Array,
    fileSize: number,
  ) => EspImageFailure | undefined;
  readonly secured: boolean;
  readonly derive: (observed: EspImageObservations) => EspImage<Metadata>;
}

const ESP32_LAYOUT: EspImageLayout<EspImageMetadata> = {
  label: "ESP image",
  headerBytes: ESP_IMAGE_HEADER_BYTES,
  admitHeader: (header, fileSize) => {
    const recognized = recognizeHeader(header, fileSize);
    if (recognized === "esp-image")
      return header.subarray(19, 23).some((byte) => byte !== 0)
        ? {
            kind: "malformed",
            message: "ESP image header reserved bytes are nonzero.",
          }
        : undefined;
    return recognized === "esp8266"
      ? { kind: "unsupported", message: ESP8266_REFUSAL }
      : {
          kind: "malformed",
          message:
            "ESP image header is not recognized: it needs magic 0xe9, at most 16 segments, ESP-IDF flash mode and speed codes, and a hash_appended byte of 0 or 1",
        };
  },
  secured: true,
  derive: deriveEspImage,
};

const ESP8266_LAYOUT: EspImageLayout<Esp8266ImageMetadata> = {
  label: "ESP8266 image",
  headerBytes: ESP8266_IMAGE_HEADER_BYTES,
  admitHeader: (header, fileSize) => {
    const admitted = admitEsp8266ImageHeader(header, fileSize);
    return admitted.ok ? undefined : admitted.error;
  },
  secured: false,
  derive: deriveEsp8266Image,
};

export const createEspImageDecoder = (
  fileSize: number,
): EspImageDecoder<EspImageMetadata> =>
  new StreamingEspImageDecoder(fileSize, ESP32_LAYOUT);

export const createEsp8266ImageDecoder = (
  fileSize: number,
): EspImageDecoder<Esp8266ImageMetadata> =>
  new StreamingEspImageDecoder(fileSize, ESP8266_LAYOUT);

type Stage =
  | "header"
  | "segment-header"
  | "segment-data"
  | "padding"
  | "checksum"
  | "digest"
  | "gap"
  | "sector"
  | "rest";

class StreamingEspImageDecoder<
  Metadata extends EspImageMetadata | Esp8266ImageMetadata,
> implements EspImageDecoder<Metadata> {
  readonly #fileSize: number;
  readonly #layout: EspImageLayout<Metadata>;
  readonly #header: Uint8Array;
  readonly #segmentHeader = new Uint8Array(ESP_IMAGE_SEGMENT_HEADER_BYTES);
  readonly #segments: ObservedSegmentHeader[] = [];
  readonly #descriptor: Uint8Array;
  readonly #digest: Uint8Array;
  readonly #sector: Uint8Array;
  readonly #sha256: Hash | undefined;
  readonly #sha384: Hash | undefined;
  #stage: Stage = "header";
  #position = 0;
  #regionStart = 0;
  #regionEnd: number;
  #segmentCount = 0;
  #checksum = CHECKSUM_SEED;
  #descriptorBytes = 0;
  #firstNonzeroPadding: number | undefined;
  #checksumOffset: number | undefined;
  #storedChecksum: number | undefined;
  #imageSha256: string | undefined;
  #imageEnd: number | undefined;
  #sectorOffset: number | undefined;
  #gapFirstUnerased: number | undefined;
  #restFirstUnerased: number | undefined;
  #contentSha256: string | undefined;
  #contentSha384: string | undefined;
  #failure: EspImageFailure | undefined;

  constructor(fileSize: number, layout: EspImageLayout<Metadata>) {
    this.#fileSize = fileSize;
    this.#layout = layout;
    this.#header = new Uint8Array(layout.headerBytes);
    this.#regionEnd = layout.headerBytes;
    this.#descriptor = layout.secured
      ? new Uint8Array(ESP_APP_DESC_BYTES)
      : new Uint8Array(0);
    this.#digest = layout.secured
      ? new Uint8Array(ESP_IMAGE_DIGEST_BYTES)
      : new Uint8Array(0);
    this.#sector = layout.secured
      ? new Uint8Array(ESP_FLASH_SECTOR_BYTES)
      : new Uint8Array(0);
    this.#sha256 = layout.secured ? createHash("sha256") : undefined;
    this.#sha384 = layout.secured ? createHash("sha384") : undefined;
  }

  get satisfied(): boolean {
    return (
      this.#failure !== undefined ||
      (this.#stage === "rest" && this.#restFirstUnerased !== undefined)
    );
  }

  write(chunk: Uint8Array): void {
    let index = 0;
    for (;;) {
      while (!this.satisfied && this.#position >= this.#regionEnd)
        this.#advance();
      if (this.satisfied || index >= chunk.length) return;
      const length = Math.min(
        chunk.length - index,
        this.#regionEnd - this.#position,
      );
      this.#consume(chunk.subarray(index, index + length));
      index += length;
    }
  }

  finish(): Result<EspImage<Metadata>, EspImageFailure> {
    if (this.#failure !== undefined) return err(this.#failure);
    const { label } = this.#layout;
    if (!this.satisfied && this.#position !== this.#fileSize)
      return err({
        kind: "malformed",
        message: `${label} input ended at offset ${offsetText(this.#position)}, before the admitted size ${offsetText(this.#fileSize)}`,
      });
    if (this.#stage === "header")
      return err(
        incompleteHeader(
          this.#header,
          this.#position,
          this.#layout.headerBytes,
          label,
        ),
      );
    return ok(
      this.#layout.derive({
        fileSize: this.#fileSize,
        observedEnd: this.#position,
        header: this.#header,
        segments: this.#segments,
        descriptorBytes: this.#descriptor.subarray(0, this.#descriptorBytes),
        checksum: this.#checksum,
        firstNonzeroPadding: this.#firstNonzeroPadding,
        checksumOffset: this.#checksumOffset,
        storedChecksum: this.#storedChecksum,
        imageSha256: this.#imageSha256,
        storedDigest: this.#digest,
        imageEnd: this.#imageEnd,
        sectorOffset: this.#sectorOffset,
        gapFirstUnerased: this.#gapFirstUnerased,
        sector: this.#sector,
        restFirstUnerased: this.#restFirstUnerased,
        signedContent: {
          sha256: this.#contentSha256,
          sha384: this.#contentSha384,
        },
      }),
    );
  }

  #consume(bytes: Uint8Array): void {
    const within = this.#position - this.#regionStart;
    switch (this.#stage) {
      case "header":
        this.#header.set(bytes, this.#position);
        break;
      case "segment-header":
        this.#segmentHeader.set(bytes, within);
        break;
      case "segment-data": {
        let checksum = this.#checksum;
        for (let index = 0; index < bytes.length; index += 1)
          checksum ^= bytes[index] ?? 0;
        this.#checksum = checksum;
        if (
          this.#layout.secured &&
          this.#segments.length === 1 &&
          this.#descriptorBytes < ESP_APP_DESC_BYTES
        ) {
          const captured = bytes.subarray(
            0,
            ESP_APP_DESC_BYTES - this.#descriptorBytes,
          );
          this.#descriptor.set(captured, this.#descriptorBytes);
          this.#descriptorBytes += captured.length;
        }
        break;
      }
      case "checksum":
        this.#storedChecksum = bytes[0];
        break;
      case "digest":
        this.#digest.set(bytes, within);
        break;
      case "gap":
        this.#gapFirstUnerased ??= firstUnerased(bytes, this.#position);
        break;
      case "sector":
        this.#sector.set(bytes, within);
        break;
      case "rest":
        this.#restFirstUnerased ??= firstUnerased(bytes, this.#position);
        break;
      case "padding":
        if (this.#firstNonzeroPadding === undefined) {
          const index = bytes.findIndex((byte) => byte !== 0);
          if (index !== -1) this.#firstNonzeroPadding = this.#position + index;
        }
        break;
    }
    if (
      this.#layout.secured &&
      (this.#sectorOffset === undefined || this.#position < this.#sectorOffset)
    ) {
      this.#sha256?.update(bytes);
      this.#sha384?.update(bytes);
    }
    this.#position += bytes.length;
  }

  #advance(): void {
    switch (this.#stage) {
      case "header": {
        this.#failure = this.#layout.admitHeader(this.#header, this.#fileSize);
        if (this.#failure !== undefined) return;
        this.#segmentCount = this.#header[1] ?? 0;
        this.#nextSegment();
        return;
      }
      case "segment-header": {
        const length = u32(this.#segmentHeader, 4);
        this.#segments.push({
          index: this.#segments.length,
          headerOffset: this.#regionStart,
          loadAddress: u32(this.#segmentHeader, 0),
          length,
        });
        this.#enter("segment-data", length);
        return;
      }
      case "segment-data":
        this.#nextSegment();
        return;
      case "padding":
        this.#enter("checksum", 1);
        return;
      case "checksum":
        if (!this.#layout.secured) {
          this.#endImage();
          return;
        }
        this.#imageSha256 = this.#sha256!.copy().digest("hex");
        if (this.#header[23] === 1)
          this.#enter("digest", ESP_IMAGE_DIGEST_BYTES);
        else this.#endImage();
        return;
      case "digest":
        this.#endImage();
        return;
      case "gap":
        this.#contentSha256 = this.#sha256!.digest("hex");
        this.#contentSha384 = this.#sha384!.digest("hex");
        this.#enter("sector", ESP_FLASH_SECTOR_BYTES);
        return;
      case "sector":
        this.#enter("rest", Number.POSITIVE_INFINITY);
        return;
      case "rest":
        return;
    }
  }

  #enter(stage: Stage, length: number): void {
    this.#stage = stage;
    this.#regionStart = this.#position;
    this.#regionEnd = this.#position + length;
  }

  #nextSegment(): void {
    if (this.#segments.length < this.#segmentCount) {
      this.#enter("segment-header", ESP_IMAGE_SEGMENT_HEADER_BYTES);
      return;
    }
    this.#checksumOffset = alignUp(this.#position + 1, 16) - 1;
    this.#enter("padding", this.#checksumOffset - this.#position);
  }

  #endImage(): void {
    this.#imageEnd = this.#position;
    if (!this.#layout.secured) {
      this.#enter("rest", Number.POSITIVE_INFINITY);
      return;
    }
    this.#sectorOffset = alignUp(this.#position, ESP_FLASH_SECTOR_BYTES);
    this.#enter("gap", this.#sectorOffset - this.#position);
  }
}
