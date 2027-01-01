import type { GgufPaddingRange } from "./GgufPadding.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { quotedExcerpt } from "../domain/excerpt.js";
import { strictUtf8Decoder } from "../domain/strictUtf8.js";
import { isUtf8 } from "node:buffer";
import { setImmediate } from "node:timers/promises";
import type { JsonValue } from "../domain/jsonValue.js";
import type {
  ModelMetadata,
  LocatedModelTensor,
  ModelArtifactPartialTensor,
} from "../domain/model/modelArtifact.js";
import { ModelHeaderReader } from "./ModelHeaderReader.js";
import { truncatedInput, unsupportedInput } from "../domain/parseFailure.js";
import {
  MODEL_ARRAY_PREVIEW,
  MODEL_METADATA_NESTING,
  MODEL_FORMAT,
  modelCapacityFailure,
  ModelReportBudget,
  rejectModel,
  scalarMetadata,
} from "./ModelFormat.js";
import { ggmlType } from "./ModelTensorTypes.js";

const NAMES = [
  "UINT8",
  "INT8",
  "UINT16",
  "INT16",
  "UINT32",
  "INT32",
  "FLOAT32",
  "BOOL",
  "STRING",
  "ARRAY",
  "UINT64",
  "INT64",
  "FLOAT64",
] as const;
const GGUF_HEADER_BYTES = 24;
const VERSION_FIELD_END = 8;
const STRING_LENGTH_BYTES = 8;
const WIDTHS = [1, 1, 2, 2, 4, 4, 4, 1, STRING_LENGTH_BYTES, 12, 8, 8, 8];
const MIN_METADATA_ROW_BYTES = STRING_LENGTH_BYTES + 4 + 1;
const TENSOR_STORAGE_FIELDS_BYTES = 4 + 8;
const SPECIFIED_TENSOR_NAME_BYTES = 64;
const DIAGNOSTIC_TENSOR_NAME_UNITS = 64;
const MIN_TENSOR_DESCRIPTOR_BYTES =
  STRING_LENGTH_BYTES + 4 + TENSOR_STORAGE_FIELDS_BYTES;

const diagnosticTensorName = (index: number, name: string): string =>
  name.length <= DIAGNOSTIC_TENSOR_NAME_UNITS
    ? name
    : `#${String(index)} (${quotedExcerpt(name, DIAGNOSTIC_TENSOR_NAME_UNITS)})`;

interface GgufProgress {
  readonly metadata: ModelMetadata[];
  readonly tensorDeclarations: ModelArtifactPartialTensor[];
  onHeader(info: {
    version: number;
    byte_order: "little" | "big";
    declared_metadata_count: number;
    declared_tensor_count: number;
  }): void;
  onAlignment(alignment: number): void;
  onTensorDirectoryStart(): void;
  onLimitation(message: string): void;
}

export class GgufHeader {
  #little = true;
  readonly #budget: ModelReportBudget;
  constructor(
    readonly reader: ModelHeaderReader,
    budget: ModelReportBudget,
  ) {
    this.#budget = budget;
  }

  async #unsigned(width: 4 | 8): Promise<bigint> {
    const offset =
      this.reader.takeOffsetSync(width) ??
      (await this.reader.takeOffset(width));
    return this.reader
      .binaryReader(this.#little)
      .word(offset, width === 4 ? 32 : 64);
  }

  async #decodeTextBytes(length: number, retain: boolean): Promise<string> {
    if (!retain && length <= 65536) {
      const slice =
        this.reader.takeSync(length) ?? (await this.reader.take(length));
      if (!isUtf8(slice)) rejectModel("GGUF string is not valid UTF-8");
      return "";
    }
    const decoder = strictUtf8Decoder("preserve");
    let result = "";
    try {
      for (let left = length; left > 0;) {
        const n = Math.min(left, 65536);
        const slice = this.reader.takeSync(n) ?? (await this.reader.take(n));
        const text = decoder.decode(slice, {
          stream: true,
        });
        if (retain) result += text;
        left -= n;
      }
      const tail = decoder.decode();
      if (retain) result += tail;
    } catch (cause) {
      if (cause instanceof TypeError)
        rejectModel("GGUF string is not valid UTF-8");
      throw cause;
    }
    return result;
  }

  async #text(
    retain: boolean,
    requiredAfter: number,
    maximum?: number,
  ): Promise<string> {
    const rawLength = await this.#unsigned(STRING_LENGTH_BYTES);
    if (maximum !== undefined && rawLength > BigInt(maximum))
      rejectModel("GGUF name exceeds its format byte limit");
    this.reader.guarantee(rawLength + BigInt(requiredAfter), "directory");
    const length = Number(rawLength);
    if (retain) this.#budget.charge(6 * length + 2);
    return this.#decodeTextBytes(length, retain);
  }

  async #value(
    type: number,
    retain: boolean,
    requiredAfter: number,
    enclosingFrames = 0,
  ): Promise<{
    value: JsonValue;
    element_type: string | null;
    element_count: number | null;
    complete: boolean;
  }> {
    const width = WIDTHS[type];
    if (width === undefined)
      rejectModel(`Unknown GGUF metadata type ${String(type)}`);
    this.reader.guarantee(width + requiredAfter, "directory");
    if (type === 8)
      return scalarMetadata(await this.#text(retain, requiredAfter));
    if (type === 9) {
      const frames = enclosingFrames + 1;
      if (frames > MODEL_METADATA_NESTING)
        throw modelCapacityFailure(
          "metadata-nesting",
          `GGUF metadata nesting exceeds ${String(MODEL_METADATA_NESTING)} array frames`,
        );
      const element = Number(await this.#unsigned(4));
      const rawCount = await this.#unsigned(8);
      const minimum = WIDTHS[element];
      if (minimum === undefined)
        rejectModel(`Unknown GGUF array element type ${String(element)}`);
      this.reader.guarantee(
        rawCount * BigInt(minimum) + BigInt(requiredAfter),
        "directory",
      );
      const count = Number(rawCount);
      const preview: JsonValue[] = [];
      if (retain)
        this.#budget.charge(128 + Math.min(count, MODEL_ARRAY_PREVIEW) * 64);
      let complete = count <= MODEL_ARRAY_PREVIEW;
      for (let index = 0; index < count; index++) {
        if (index % 4096 === 4095) await setImmediate();
        if (
          element !== 8 &&
          element !== 9 &&
          (!retain || index >= MODEL_ARRAY_PREVIEW)
        ) {
          let left = (count - index) * minimum;
          while (left > 0) {
            const size = Math.min(left, 65536);
            const bytes = await this.reader.take(size);
            if (element === 7 && bytes.some((byte) => byte !== 0 && byte !== 1))
              rejectModel("GGUF boolean must be 0 or 1");
            left -= size;
          }
          break;
        }
        const keep = retain && index < MODEL_ARRAY_PREVIEW;
        const remaining = (count - index - 1) * minimum + requiredAfter;
        if (element === 8) {
          this.reader.guarantee(minimum + remaining, "directory");
          if (!keep) {
            const lenOffset = this.reader.takeOffsetSync(STRING_LENGTH_BYTES);
            if (lenOffset !== undefined) {
              const rawLength = this.reader
                .binaryReader(this.#little)
                .word(lenOffset, 64);
              this.reader.guarantee(rawLength + BigInt(remaining), "directory");
              const length = Number(rawLength);
              if (length <= 65536) {
                const slice =
                  this.reader.takeSync(length) ??
                  (await this.reader.take(length));
                if (!isUtf8(slice))
                  rejectModel("GGUF string is not valid UTF-8");
                continue;
              }
              await this.#decodeTextBytes(length, false);
              continue;
            }
          }
          const text = await this.#text(keep, remaining);
          if (keep) preview.push(text);
          continue;
        }
        const value = await this.#value(element, keep, remaining, frames);
        if (keep)
          preview.push(
            element === 9
              ? {
                  type: "ARRAY",
                  element_type: value.element_type,
                  element_count: value.element_count,
                  preview: value.value,
                  preview_complete: value.complete,
                }
              : value.value,
          );
        complete &&= value.complete;
      }
      return {
        value: preview,
        element_type: NAMES[element] ?? null,
        element_count: count,
        complete,
      };
    }
    const offset =
      this.reader.takeOffsetSync(width) ??
      (await this.reader.takeOffset(width));
    const b = this.reader.binaryReader(this.#little);
    let value: JsonValue;
    switch (type) {
      case 0:
        value = b.u8(offset);
        break;
      case 1:
        value = b.i8(offset);
        break;
      case 2:
        value = b.u16(offset);
        break;
      case 3:
        value = b.i16(offset);
        break;
      case 4:
        value = b.u32(offset);
        break;
      case 5:
        value = b.i32(offset);
        break;
      case 6:
        value = b.f32(offset);
        break;
      case 7: {
        const byte = b.u8(offset);
        if (byte !== 0 && byte !== 1)
          rejectModel("GGUF boolean must be 0 or 1");
        value = byte === 1;
        break;
      }
      case 10:
        value = b.word(offset, 64).toString();
        break;
      case 11:
        value = b.i64(offset).toString();
        break;
      case 12:
        value = b.f64(offset);
        break;
      default:
        return rejectModel("Unsupported GGUF scalar");
    }
    if (Object.is(value, -0)) value = "-0";
    if (typeof value === "number" && !Number.isFinite(value))
      value = Number.isNaN(value)
        ? "NaN"
        : value > 0
          ? "+Infinity"
          : "-Infinity";
    return scalarMetadata(retain ? value : null);
  }

  async read(progress?: GgufProgress): Promise<{
    version: number;
    byte_order: "little" | "big";
    alignment: number;
    tensor_data_offset: number;
    metadata: ModelMetadata[];
    tensors: LocatedModelTensor[];
    limitations: string[];
    unindexed_bytes: number | null;
    padding_ranges: GgufPaddingRange[];
  }> {
    const truncatedHeader = (): never => {
      throw truncatedInput(
        MODEL_FORMAT,
        `GGUF header needs ${String(GGUF_HEADER_BYTES)} bytes; the file holds ${String(this.reader.size)}`,
        {
          offset: 0,
          field: "header",
          extent: {
            availableBytes: this.reader.size,
            requiredBytes: GGUF_HEADER_BYTES,
          },
        },
      );
    };
    if (this.reader.size < VERSION_FIELD_END) truncatedHeader();
    await this.reader.take(4);
    const versionBytes = await this.reader.take(4);
    const littleVersion = new BinaryReader(versionBytes, true, "gguf").u32(0);
    const bigVersion = new BinaryReader(versionBytes, false, "gguf").u32(0);
    let version: number;
    if (littleVersion === 2 || littleVersion === 3) {
      this.#little = true;
      version = littleVersion;
    } else if (bigVersion === 2 || bigVersion === 3) {
      this.#little = false;
      version = bigVersion;
    } else {
      throw unsupportedInput(
        MODEL_FORMAT,
        `GGUF version bytes ${versionBytes.toString("hex")} are unsupported (little-endian ${String(littleVersion)}, big-endian ${String(bigVersion)}; byte order unknown); supported versions are 2 and 3`,
      );
    }
    if (!this.#little && version !== 3)
      rejectModel("Big-endian GGUF requires version 3");
    if (this.reader.size < GGUF_HEADER_BYTES) truncatedHeader();
    const rawTensorCount = await this.#unsigned(8);
    const rawMetadataCount = await this.#unsigned(8);
    const minimumDirectoryBytes =
      rawTensorCount * BigInt(MIN_TENSOR_DESCRIPTOR_BYTES) +
      rawMetadataCount * BigInt(MIN_METADATA_ROW_BYTES);
    const directoryStart = this.reader.position;
    this.reader.requireFileExtent(directoryStart, minimumDirectoryBytes, {
      offset: directoryStart,
      field: "directory",
    });
    const tensorCount = Number(rawTensorCount);
    const metadataCount = Number(rawMetadataCount);
    progress?.onHeader({
      version,
      byte_order: this.#little ? "little" : "big",
      declared_metadata_count: metadataCount,
      declared_tensor_count: tensorCount,
    });
    this.reader.guarantee(minimumDirectoryBytes, "directory");
    this.#budget.charge((tensorCount + metadataCount) * 512);
    const metadata: ModelMetadata[] = progress?.metadata ?? [];
    const keys = new Set<string>();
    let alignment = 32;
    let remainingDirectoryBytes = Number(minimumDirectoryBytes);
    for (let index = 0; index < metadataCount; index++) {
      this.reader.guarantee(remainingDirectoryBytes, "directory");
      remainingDirectoryBytes -= MIN_METADATA_ROW_BYTES;
      const start = this.reader.position;
      const key = await this.#text(
        true,
        remainingDirectoryBytes + MIN_METADATA_ROW_BYTES - STRING_LENGTH_BYTES,
        65535,
      );
      if (
        !/^[a-z0-9]+(?:[_-][a-z0-9]+)*(?:\.[a-z0-9]+(?:[_-][a-z0-9]+)*)*$/u.test(
          key,
        )
      )
        rejectModel(
          "GGUF metadata keys require lowercase ASCII hierarchy components",
        );
      if (keys.has(key)) rejectModel(`Duplicate GGUF metadata key ${key}`);
      keys.add(key);
      const type = Number(await this.#unsigned(4));
      const parsed = await this.#value(type, true, remainingDirectoryBytes);
      const row = {
        index,
        key,
        type: NAMES[type] ?? String(type),
        value: parsed.value,
        element_type: parsed.element_type,
        element_count: parsed.element_count,
        preview_complete: parsed.complete,
        source_offset: start,
        source_length: this.reader.position - start,
        json_pointer: null,
      } satisfies ModelMetadata;
      if (key === "general.alignment") {
        if (
          type !== 4 ||
          typeof parsed.value !== "number" ||
          parsed.value === 0 ||
          parsed.value % 8 !== 0
        )
          rejectModel(
            "GGUF general.alignment must be a positive UINT32 multiple of eight",
          );
        alignment = parsed.value;
        progress?.onAlignment(alignment);
      }
      metadata.push(row);
    }
    if (!keys.has("general.alignment")) progress?.onAlignment(alignment);
    progress?.onTensorDirectoryStart();
    const tensors: ModelArtifactPartialTensor[] =
      progress?.tensorDeclarations ?? [];
    const names = new Set<string>();
    const limitations = new Set<string>();
    const note = (message: string): void => {
      if (limitations.has(message)) return;
      limitations.add(message);
      progress?.onLimitation(message);
    };
    for (let index = 0; index < tensorCount; index++) {
      this.reader.guarantee(remainingDirectoryBytes, "directory");
      remainingDirectoryBytes -= MIN_TENSOR_DESCRIPTOR_BYTES;
      const start = this.reader.position;
      const name = await this.#text(
        true,
        remainingDirectoryBytes +
          MIN_TENSOR_DESCRIPTOR_BYTES -
          STRING_LENGTH_BYTES,
      );
      if (names.has(name))
        rejectModel(
          `Duplicate GGUF tensor name ${diagnosticTensorName(index, name)}`,
        );
      names.add(name);
      if (Buffer.byteLength(name) > SPECIFIED_TENSOR_NAME_BYTES)
        note(
          `Some tensor names are longer than the ${String(SPECIFIED_TENSOR_NAME_BYTES)} bytes that the GGUF specification allows. stable-diffusion.cpp writes such names; programs that keep the default ggml name limit cannot load the file.`,
        );
      const dimensions = Number(await this.#unsigned(4));
      if (dimensions > 4)
        rejectModel("GGUF tensor dimension count must be at most 4");
      this.reader.guarantee(
        dimensions * 8 + TENSOR_STORAGE_FIELDS_BYTES + remainingDirectoryBytes,
        "directory",
      );
      const shape: string[] = [];
      let parameters = 1n;
      for (let d = 0; d < dimensions; d++) {
        const value = await this.#unsigned(8);
        shape.push(value.toString());
        parameters *= value;
      }
      const id = Number(await this.#unsigned(4));
      const rawOffset = await this.#unsigned(8);
      if (rawOffset > BigInt(Number.MAX_SAFE_INTEGER))
        rejectModel("Declared extent is outside the file");
      const offset = Number(rawOffset);
      if (offset % alignment !== 0)
        rejectModel(
          `GGUF tensor ${diagnosticTensorName(index, name)} offset is not aligned`,
        );
      const type = ggmlType(id);
      let length: number | null = null;
      if (type !== undefined) {
        const [, rowElementMultiple, blockBytes, limitation] = type;
        if (BigInt(shape[0] ?? "1") % BigInt(rowElementMultiple) !== 0n)
          rejectModel(
            `GGUF tensor ${diagnosticTensorName(index, name)} first dimension must be a multiple of ${String(rowElementMultiple)} elements`,
          );
        if (
          limitation !== undefined &&
          (parameters !== 0n || limitation.kind === "type-identity")
        )
          note(limitation.reason);
        if (parameters === 0n) length = 0;
        else if (blockBytes !== null) {
          const bytes =
            (parameters / BigInt(rowElementMultiple)) * BigInt(blockBytes);
          if (bytes > BigInt(Number.MAX_SAFE_INTEGER))
            rejectModel(
              `GGUF tensor ${diagnosticTensorName(index, name)} declared byte length exceeds the file`,
            );
          length = Number(bytes);
        }
      } else
        note(
          `Unknown tensor type UNKNOWN_${String(id)} prevents storage-size validation.`,
        );
      const tensor = {
        index,
        name,
        type: type?.[0] ?? `UNKNOWN_${String(id)}`,
        type_id: id,
        shape,
        data_offset: offset,
        file_offset: null,
        byte_length: length,
        parameter_count: parameters.toString(),
        byte_length_state: length === null ? "unknown" : "derived",
        storage_validation: "not-established",
        source_offset: start,
        source_length: this.reader.position - start,
        json_pointer: null,
      } satisfies ModelArtifactPartialTensor;
      tensors.push(tensor);
    }
    const directoryEnd = this.reader.position;
    const alignedDataOffset = Math.ceil(directoryEnd / alignment) * alignment;
    const tensor_data_offset =
      tensorCount === 0 && this.reader.size === directoryEnd
        ? directoryEnd
        : alignedDataOffset;
    this.reader.requireFileExtent(
      directoryEnd,
      BigInt(tensor_data_offset - directoryEnd),
      { offset: directoryEnd, field: "tensor_data_offset" },
    );
    for (const tensor of tensors) {
      const offset = BigInt(tensor_data_offset) + BigInt(tensor.data_offset);
      const field =
        tensor.name.length <= DIAGNOSTIC_TENSOR_NAME_UNITS
          ? `tensors.${tensor.name}.data_offset`
          : `tensors[${String(tensor.index)}].data_offset`;
      this.reader.requireFileExtent(
        tensor_data_offset,
        BigInt(tensor.data_offset) + BigInt(tensor.byte_length ?? 0),
        {
          offset: tensor_data_offset,
          field,
        },
      );
      tensor.file_offset = Number(offset);
    }
    const completeTensors: LocatedModelTensor[] = tensors.map((tensor) => ({
      ...tensor,
      file_offset: tensor.file_offset!,
      storage_validation:
        tensor.byte_length === null ? "unknown" : "consistent",
    }));
    const intervals = [...completeTensors].sort(
      (a, b) => a.file_offset - b.file_offset,
    );
    const padding_ranges: GgufPaddingRange[] =
      tensor_data_offset === directoryEnd
        ? []
        : [{ start: directoryEnd, end: tensor_data_offset }];
    let end = tensor_data_offset;
    let unindexed = 0;
    let accounted = true;
    const accountGap = (next: number, where: string): void => {
      const gap = next - end;
      const padding =
        (alignment - ((end - tensor_data_offset) % alignment)) % alignment;
      if (!accounted || gap <= 0) return;
      if (gap === padding) {
        padding_ranges.push({ start: end, end: next });
        return;
      }
      unindexed += gap;
      note(
        `${String(gap)} unindexed byte(s) ${where}, starting at offset ${String(end)}, were not decoded.`,
      );
    };
    for (const [index, row] of intervals.entries()) {
      if (
        row.byte_length !== null &&
        row.file_offset < end &&
        row.byte_length !== 0
      )
        rejectModel(
          `Overlapping tensor byte ranges at ${diagnosticTensorName(row.index, row.name)}`,
        );
      accountGap(
        row.file_offset,
        index === 0
          ? "before the first declared GGUF extent"
          : "between declared GGUF extents",
      );
      if (row.byte_length === null) accounted = false;
      else end = Math.max(end, row.file_offset + row.byte_length);
    }
    accountGap(this.reader.size, "after the last declared GGUF extent");
    return {
      version,
      byte_order: this.#little ? "little" : "big",
      alignment,
      tensor_data_offset,
      metadata,
      tensors: completeTensors,
      limitations: [...limitations],
      unindexed_bytes: accounted ? unindexed : null,
      padding_ranges,
    };
  }
}
