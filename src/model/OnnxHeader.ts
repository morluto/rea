import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import {
  assertArtifactReadActive,
  ArtifactReaderFailure,
  yieldArtifactRead,
} from "../resources/index.js";
import {
  ParseFailureError,
  truncatedInput,
  unrecognizedInput,
} from "../domain/parseFailure.js";
import type {
  ModelMetadata,
  ModelTensor,
  OnnxFacts,
} from "../domain/model/modelArtifact.js";
import {
  MODEL_FORMAT,
  MODEL_HEADER_BYTES,
  ModelReportBudget,
  modelCapacityFailure,
  rejectModel,
} from "./ModelFormat.js";
import { onnxDataType } from "./ModelTensorTypes.js";
import { compareUtf16Strings } from "../domain/canonicalOrdering.js";

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LENGTH_DELIMITED = 2;
const WIRE_FIXED32 = 5;

const MAX_VARINT_BYTES = 10;
const READ_CHUNK_BYTES = 65_536;
const FULL_HASH_CHUNK_BYTES = 1024 * 1024;
const ROWS_PER_YIELD = 128;

const notRecognized = () =>
  unrecognizedInput(
    MODEL_FORMAT,
    "File does not contain a GGUF, safetensors or ONNX header",
  );

class OnnxStream {
  position = 0;
  headerLength = 0;
  #buf = Buffer.alloc(0);
  #bufStart = 0;
  #bufEnd = 0;
  readonly #hash = createHash("sha256");

  constructor(
    readonly file: FileHandle,
    readonly size: number,
    readonly signal?: AbortSignal,
  ) {}

  #chargeHeader(bytes: number): void {
    this.headerLength += bytes;
    if (this.headerLength > MODEL_HEADER_BYTES)
      throw modelCapacityFailure(
        "header-bytes",
        "Model header exceeds 100,000,000 bytes. This release has no runtime override.",
      );
  }

  async #ensure(needed: number, field: string): Promise<void> {
    assertArtifactReadActive(this.signal);
    if (this.position + needed > this.size) {
      throw truncatedInput(
        MODEL_FORMAT,
        `${field} needs ${String(this.position + needed)} bytes; the file holds ${String(this.size)}`,
        {
          offset: this.position,
          field,
          extent: {
            availableBytes: Math.max(0, this.size - this.position),
            requiredBytes: needed,
          },
        },
      );
    }
    if (this.position + needed <= this.#bufEnd) return;
    const toRead = Math.min(
      this.size - this.position,
      Math.max(needed, READ_CHUNK_BYTES),
    );
    const next = Buffer.allocUnsafe(toRead);
    const retained =
      this.position >= this.#bufStart && this.position < this.#bufEnd
        ? this.#bufEnd - this.position
        : 0;
    if (retained > 0) {
      this.#buf.copy(
        next,
        0,
        this.position - this.#bufStart,
        this.#bufEnd - this.#bufStart,
      );
    }
    let filled = retained;
    while (filled < toRead) {
      assertArtifactReadActive(this.signal);
      const { bytesRead } = await this.file.read(
        next,
        filled,
        toRead - filled,
        this.position + filled,
      );
      if (bytesRead === 0)
        throw new ArtifactReaderFailure(
          "integrity",
          "Model header ended before its admitted file extent",
          { integrityCheck: "read-coverage" },
        );
      filled += bytesRead;
    }
    this.#buf = next;
    this.#bufStart = this.position;
    this.#bufEnd = this.position + filled;
  }

  async readByte(field: string): Promise<number> {
    await this.#ensure(1, field);
    this.#chargeHeader(1);
    const byte = this.#buf[this.position - this.#bufStart]!;
    this.#hash.update(
      this.#buf.subarray(
        this.position - this.#bufStart,
        this.position - this.#bufStart + 1,
      ),
    );
    this.position += 1;
    return byte;
  }

  async readBytes(length: number, field: string): Promise<Buffer> {
    if (!Number.isSafeInteger(length) || length < 0)
      rejectModel(`Invalid ONNX field length for ${field}`, {
        offset: this.position,
        field,
      });
    if (length === 0) return Buffer.alloc(0);
    await this.#ensure(length, field);
    this.#chargeHeader(length);
    const start = this.position - this.#bufStart;
    const slice = Buffer.from(this.#buf.subarray(start, start + length));
    this.#hash.update(slice);
    this.position += length;
    return slice;
  }

  async skipDeclarationBytes(length: number, field: string): Promise<void> {
    if (!Number.isSafeInteger(length) || length < 0)
      rejectModel(`Invalid ONNX field length for ${field}`, {
        offset: this.position,
        field,
      });
    let remaining = length;
    while (remaining > 0) {
      const chunk = Math.min(remaining, READ_CHUNK_BYTES);
      await this.#ensure(chunk, field);
      this.#chargeHeader(chunk);
      const start = this.position - this.#bufStart;
      this.#hash.update(this.#buf.subarray(start, start + chunk));
      this.position += chunk;
      remaining -= chunk;
    }
  }

  skipPayload(length: number, field: string): void {
    if (!Number.isSafeInteger(length) || length < 0)
      rejectModel(`Invalid ONNX payload length for ${field}`, {
        offset: this.position,
        field,
      });
    if (this.position + length > this.size) {
      throw truncatedInput(
        MODEL_FORMAT,
        `${field} needs ${String(this.position + length)} bytes; the file holds ${String(this.size)}`,
        {
          offset: this.position,
          field,
          extent: {
            availableBytes: Math.max(0, this.size - this.position),
            requiredBytes: length,
          },
        },
      );
    }
    this.position += length;
    if (this.position > this.#bufEnd) {
      this.#buf = Buffer.alloc(0);
      this.#bufStart = this.position;
      this.#bufEnd = this.position;
    }
  }

  async readVarint(field: string, hashBytes = true): Promise<bigint> {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < MAX_VARINT_BYTES; i++) {
      let byte: number;
      if (hashBytes) {
        byte = await this.readByte(field);
      } else {
        await this.#ensure(1, field);
        byte = this.#buf[this.position - this.#bufStart]!;
        this.position += 1;
      }
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    rejectModel(`ONNX varint exceeds 64 bits in ${field}`, {
      offset: this.position,
      field,
    });
  }

  async readLength(field: string): Promise<number> {
    const start = this.position;
    const raw = await this.readVarint(field);
    if (raw > BigInt(this.size - this.position)) {
      throw truncatedInput(
        MODEL_FORMAT,
        `${field} needs ${String(BigInt(this.position) + raw)} bytes; the file holds ${String(this.size)}`,
        {
          offset: start,
          field,
          extent: {
            availableBytes: Math.max(0, this.size - start),
            requiredBytes:
              raw > BigInt(Number.MAX_SAFE_INTEGER - (this.position - start))
                ? Number.MAX_SAFE_INTEGER
                : this.position - start + Number(raw),
          },
        },
      );
    }
    return Number(raw);
  }

  async readTag(
    end: number,
    field: string,
  ): Promise<{ fieldNumber: number; wireType: number } | undefined> {
    if (this.position >= end) return undefined;
    const tag = await this.readVarint(field);
    const wireType = Number(tag & 0x7n);
    const fieldNumber = Number(tag >> 3n);
    if (
      fieldNumber <= 0 ||
      (wireType !== WIRE_VARINT &&
        wireType !== WIRE_FIXED64 &&
        wireType !== WIRE_LENGTH_DELIMITED &&
        wireType !== WIRE_FIXED32)
    ) {
      rejectModel(
        `Unsupported protobuf wire type ${String(wireType)} in ${field}`,
        {
          offset: this.position,
          field,
        },
      );
    }
    return { fieldNumber, wireType };
  }

  async skipField(
    wireType: number,
    field: string,
    hashBytes = true,
  ): Promise<void> {
    if (wireType === WIRE_VARINT) {
      await this.readVarint(field, hashBytes);
      return;
    }
    if (wireType === WIRE_FIXED64) {
      if (hashBytes) await this.skipDeclarationBytes(8, field);
      else this.skipPayload(8, field);
      return;
    }
    if (wireType === WIRE_FIXED32) {
      if (hashBytes) await this.skipDeclarationBytes(4, field);
      else this.skipPayload(4, field);
      return;
    }
    const len = await this.readLength(field);
    if (hashBytes) await this.skipDeclarationBytes(len, field);
    else this.skipPayload(len, field);
  }

  async readString(field: string, budget: ModelReportBudget): Promise<string> {
    const len = await this.readLength(field);
    budget.charge(2 * len + 16);
    const bytes = await this.readBytes(len, field);
    try {
      return decodeStrictUtf8(bytes, "preserve");
    } catch (cause) {
      if (cause instanceof TypeError)
        rejectModel(`Invalid UTF-8 in ONNX ${field}`, {
          offset: this.position - len,
          field,
        });
      throw cause;
    }
  }

  async finish(full: boolean): Promise<{
    header_sha256: string;
    sha256: string | null;
    bytes_read: number;
  }> {
    const header_sha256 = this.#hash.copy().digest("hex");
    if (!full) {
      return {
        header_sha256,
        sha256: null,
        bytes_read: this.headerLength,
      };
    }
    const fullHash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(FULL_HASH_CHUNK_BYTES);
    let pos = 0;
    while (pos < this.size) {
      assertArtifactReadActive(this.signal);
      const { bytesRead } = await this.file.read(
        buffer,
        0,
        Math.min(buffer.length, this.size - pos),
        pos,
      );
      if (bytesRead === 0)
        throw new ArtifactReaderFailure(
          "integrity",
          "Model ended before its admitted extent during full-file hashing",
          { integrityCheck: "read-coverage" },
        );
      fullHash.update(buffer.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return {
      header_sha256,
      sha256: fullHash.digest("hex"),
      bytes_read: this.size,
    };
  }
}

const asInt64 = (raw: bigint): bigint =>
  raw >= 0x8000_0000_0000_0000n ? raw - 0x1_0000_0000_0000_0000n : raw;

const asInt32 = (raw: bigint): number => {
  const low = Number(raw & 0xffff_ffffn);
  return low >= 0x8000_0000 ? low - 0x1_0000_0000 : low;
};

const toSafeCount = (value: bigint, field: string, offset: number): number => {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    rejectModel(`ONNX integer out of range in ${field}`, { offset, field });
  return Number(value);
};

const parseStringStringEntry = async (
  stream: OnnxStream,
  end: number,
  field: string,
  budget: ModelReportBudget,
): Promise<{ key: string; value: string }> => {
  let key = "";
  let value = "";
  while (stream.position < end) {
    const tag = await stream.readTag(end, field);
    if (tag === undefined) break;
    if (tag.fieldNumber === 1 && tag.wireType === WIRE_LENGTH_DELIMITED) {
      key = await stream.readString(`${field}.key`, budget);
    } else if (
      tag.fieldNumber === 2 &&
      tag.wireType === WIRE_LENGTH_DELIMITED
    ) {
      value = await stream.readString(`${field}.value`, budget);
    } else {
      await stream.skipField(tag.wireType, field);
    }
  }
  if (stream.position !== end)
    rejectModel(`ONNX submessage length mismatch in ${field}`, {
      offset: stream.position,
      field,
    });
  return { key, value };
};

const parseOpsetImport = async (
  stream: OnnxStream,
  end: number,
  budget: ModelReportBudget,
): Promise<{ domain: string; version: number }> => {
  let domain = "";
  let version = 0;
  while (stream.position < end) {
    const tag = await stream.readTag(end, "opset_import");
    if (tag === undefined) break;
    if (tag.fieldNumber === 1 && tag.wireType === WIRE_LENGTH_DELIMITED) {
      domain = await stream.readString("opset_import.domain", budget);
    } else if (tag.fieldNumber === 2 && tag.wireType === WIRE_VARINT) {
      version = toSafeCount(
        asInt64(await stream.readVarint("opset_import.version")),
        "opset_import.version",
        stream.position,
      );
    } else {
      await stream.skipField(tag.wireType, "opset_import");
    }
  }
  if (stream.position !== end)
    rejectModel("ONNX submessage length mismatch in opset_import", {
      offset: stream.position,
      field: "opset_import",
    });
  return { domain: domain === "" ? "ai.onnx" : domain, version };
};

const parseTensorShape = async (
  stream: OnnxStream,
  end: number,
  budget: ModelReportBudget,
): Promise<(string | null)[]> => {
  const dims: (string | null)[] = [];
  while (stream.position < end) {
    const tag = await stream.readTag(end, "shape");
    if (tag === undefined) break;
    if (tag.fieldNumber === 1 && tag.wireType === WIRE_LENGTH_DELIMITED) {
      const dimLen = await stream.readLength("shape.dim");
      const dimEnd = stream.position + dimLen;
      let dimValue: string | null = null;
      let dimParam: string | null = null;
      while (stream.position < dimEnd) {
        const dimTag = await stream.readTag(dimEnd, "shape.dim");
        if (dimTag === undefined) break;
        if (dimTag.fieldNumber === 1 && dimTag.wireType === WIRE_VARINT) {
          dimValue = asInt64(
            await stream.readVarint("shape.dim.dim_value"),
          ).toString();
        } else if (
          dimTag.fieldNumber === 2 &&
          dimTag.wireType === WIRE_LENGTH_DELIMITED
        ) {
          dimParam = await stream.readString("shape.dim.dim_param", budget);
        } else {
          await stream.skipField(dimTag.wireType, "shape.dim");
        }
      }
      if (stream.position !== dimEnd)
        rejectModel("ONNX submessage length mismatch in shape.dim", {
          offset: stream.position,
          field: "shape.dim",
        });
      budget.charge(24);
      dims.push(dimParam ?? dimValue);
    } else {
      await stream.skipField(tag.wireType, "shape");
    }
  }
  if (stream.position !== end)
    rejectModel("ONNX submessage length mismatch in shape", {
      offset: stream.position,
      field: "shape",
    });
  return dims;
};

const parseValueInfo = async (
  stream: OnnxStream,
  end: number,
  field: string,
  budget: ModelReportBudget,
): Promise<OnnxFacts["inputs"][number]> => {
  let name = "";
  let typeId: number | null = null;
  let typeName: string | null = null;
  let shape: (string | null)[] | null = null;
  while (stream.position < end) {
    const tag = await stream.readTag(end, field);
    if (tag === undefined) break;
    if (tag.fieldNumber === 1 && tag.wireType === WIRE_LENGTH_DELIMITED) {
      name = await stream.readString(`${field}.name`, budget);
    } else if (
      tag.fieldNumber === 2 &&
      tag.wireType === WIRE_LENGTH_DELIMITED
    ) {
      const typeLen = await stream.readLength(`${field}.type`);
      const typeEnd = stream.position + typeLen;
      while (stream.position < typeEnd) {
        const typeTag = await stream.readTag(typeEnd, `${field}.type`);
        if (typeTag === undefined) break;
        if (
          typeTag.fieldNumber === 1 &&
          typeTag.wireType === WIRE_LENGTH_DELIMITED
        ) {
          const tensorLen = await stream.readLength(
            `${field}.type.tensor_type`,
          );
          const tensorEnd = stream.position + tensorLen;
          while (stream.position < tensorEnd) {
            const ttTag = await stream.readTag(
              tensorEnd,
              `${field}.type.tensor_type`,
            );
            if (ttTag === undefined) break;
            if (ttTag.fieldNumber === 1 && ttTag.wireType === WIRE_VARINT) {
              typeId = asInt32(
                await stream.readVarint(`${field}.type.elem_type`),
              );
              const info = onnxDataType(typeId);
              typeName =
                info === undefined ? `TYPE_${String(typeId)}` : info[0];
            } else if (
              ttTag.fieldNumber === 2 &&
              ttTag.wireType === WIRE_LENGTH_DELIMITED
            ) {
              const shapeLen = await stream.readLength(`${field}.type.shape`);
              shape = await parseTensorShape(
                stream,
                stream.position + shapeLen,
                budget,
              );
            } else {
              await stream.skipField(
                ttTag.wireType,
                `${field}.type.tensor_type`,
              );
            }
          }
          if (stream.position !== tensorEnd)
            rejectModel(
              `ONNX submessage length mismatch in ${field}.type.tensor_type`,
              {
                offset: stream.position,
                field: `${field}.type.tensor_type`,
              },
            );
        } else {
          await stream.skipField(typeTag.wireType, `${field}.type`);
        }
      }
      if (stream.position !== typeEnd)
        rejectModel(`ONNX submessage length mismatch in ${field}.type`, {
          offset: stream.position,
          field: `${field}.type`,
        });
    } else {
      await stream.skipField(tag.wireType, field);
    }
  }
  if (stream.position !== end)
    rejectModel(`ONNX submessage length mismatch in ${field}`, {
      offset: stream.position,
      field,
    });
  budget.charge(64);
  return { name, type: typeName, type_id: typeId, shape };
};

const parseNode = async (
  stream: OnnxStream,
  end: number,
  budget: ModelReportBudget,
): Promise<{ domain: string; opType: string }> => {
  let domain = "";
  let opType = "";
  while (stream.position < end) {
    const tag = await stream.readTag(end, "graph.node");
    if (tag === undefined) break;
    if (tag.fieldNumber === 4 && tag.wireType === WIRE_LENGTH_DELIMITED) {
      opType = await stream.readString("graph.node.op_type", budget);
    } else if (
      tag.fieldNumber === 7 &&
      tag.wireType === WIRE_LENGTH_DELIMITED
    ) {
      domain = await stream.readString("graph.node.domain", budget);
    } else {
      await stream.skipField(tag.wireType, "graph.node");
    }
  }
  if (stream.position !== end)
    rejectModel("ONNX submessage length mismatch in graph.node", {
      offset: stream.position,
      field: "graph.node",
    });
  return { domain: domain === "" ? "ai.onnx" : domain, opType };
};

const TYPED_PAYLOAD_FIELDS: Readonly<Record<number, string>> = {
  4: "float_data",
  5: "int32_data",
  6: "string_data",
  7: "int64_data",
  10: "double_data",
  11: "uint64_data",
};

const parseDecimalCount = (raw: string): number | null => {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) return null;
  const value = BigInt(raw);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
};

const parseInitializer = async (
  stream: OnnxStream,
  index: number,
  sourceOffset: number,
  sourceLength: number,
  end: number,
  budget: ModelReportBudget,
): Promise<{
  tensor: ModelTensor;
  external: OnnxFacts["external_initializers"][number] | undefined;
  limitations: string[];
}> => {
  const dims: bigint[] = [];
  let dataTypeId = 0;
  let name = "";
  let rawDataOffset: number | null = null;
  let rawDataLength: number | null = null;
  let dataLocation = 0;
  const externalEntries: { key: string; value: string }[] = [];
  const typedFields = new Set<string>();

  while (stream.position < end) {
    const tag = await stream.readTag(end, "graph.initializer");
    if (tag === undefined) break;
    const { fieldNumber, wireType } = tag;
    if (fieldNumber === 1) {
      if (wireType === WIRE_VARINT) {
        dims.push(asInt64(await stream.readVarint("initializer.dims")));
      } else if (wireType === WIRE_LENGTH_DELIMITED) {
        const packedLen = await stream.readLength("initializer.dims");
        const packedEnd = stream.position + packedLen;
        while (stream.position < packedEnd) {
          dims.push(asInt64(await stream.readVarint("initializer.dims")));
        }
        if (stream.position !== packedEnd)
          rejectModel("ONNX packed dims length mismatch", {
            offset: stream.position,
            field: "initializer.dims",
          });
      } else {
        await stream.skipField(wireType, "initializer.dims");
      }
    } else if (fieldNumber === 2 && wireType === WIRE_VARINT) {
      dataTypeId = asInt32(await stream.readVarint("initializer.data_type"));
    } else if (fieldNumber === 8 && wireType === WIRE_LENGTH_DELIMITED) {
      name = await stream.readString("initializer.name", budget);
    } else if (fieldNumber === 9 && wireType === WIRE_LENGTH_DELIMITED) {
      const len = await stream.readLength("initializer.raw_data");
      rawDataOffset = stream.position;
      rawDataLength = len;
      stream.skipPayload(len, "initializer.raw_data");
    } else if (fieldNumber === 13 && wireType === WIRE_LENGTH_DELIMITED) {
      const entryLen = await stream.readLength("initializer.external_data");
      externalEntries.push(
        await parseStringStringEntry(
          stream,
          stream.position + entryLen,
          "initializer.external_data",
          budget,
        ),
      );
    } else if (fieldNumber === 14 && wireType === WIRE_VARINT) {
      dataLocation = asInt32(
        await stream.readVarint("initializer.data_location"),
      );
    } else if (Object.hasOwn(TYPED_PAYLOAD_FIELDS, fieldNumber)) {
      typedFields.add(TYPED_PAYLOAD_FIELDS[fieldNumber]!);
      await stream.skipField(
        wireType,
        `initializer.${TYPED_PAYLOAD_FIELDS[fieldNumber]!}`,
        false,
      );
    } else {
      await stream.skipField(wireType, "graph.initializer");
    }
  }
  if (stream.position !== end)
    rejectModel("ONNX submessage length mismatch in graph.initializer", {
      offset: stream.position,
      field: "graph.initializer",
    });

  for (const dim of dims) {
    if (dim < 0n)
      rejectModel(
        `Negative dimension ${dim.toString()} in ONNX initializer ${name}`,
        {
          offset: sourceOffset,
          field: "initializer.dims",
        },
      );
  }
  const parameterCount = dims.reduce((acc, dim) => acc * dim, 1n);
  const typeInfo = onnxDataType(dataTypeId);
  const typeName =
    typeInfo === undefined ? `TYPE_${String(dataTypeId)}` : typeInfo[0];
  const bits = typeInfo?.[1] ?? null;
  const derivedBytesBig =
    bits === null ? null : (parameterCount * BigInt(bits) + 7n) / 8n;
  const derivedBytes =
    derivedBytesBig !== null &&
    derivedBytesBig <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(derivedBytesBig)
      : null;

  const limitations: string[] = [];
  let external: OnnxFacts["external_initializers"][number] | undefined;
  let dataOffset: number | null = null;
  let fileOffset: number | null = null;
  let byteLength: number | null = null;
  let byteLengthState: ModelTensor["byte_length_state"] = "unknown";
  let storageValidation: ModelTensor["storage_validation"] = "unknown";

  if (dataLocation === 1 || externalEntries.length > 0) {
    const map = new Map(externalEntries.map((e) => [e.key, e.value]));
    const location = map.get("location") ?? "";
    const offsetRaw = map.get("offset");
    const lengthRaw = map.get("length");
    const extOffset =
      offsetRaw === undefined ? null : parseDecimalCount(offsetRaw);
    const extLength =
      lengthRaw === undefined ? null : parseDecimalCount(lengthRaw);
    external = {
      name,
      location,
      offset: extOffset,
      length: extLength,
      checksum: map.get("checksum") ?? null,
    };
    dataOffset = extOffset;
    fileOffset = null;
    if (extLength !== null) {
      byteLength = extLength;
      byteLengthState = "declared";
    } else if (derivedBytes !== null) {
      byteLength = derivedBytes;
      byteLengthState = "derived";
    }
    limitations.push(
      `Initializer "${name}" declares external data at "${location || "<unspecified>"}" (${extOffset === null ? "offset unknown" : `offset ${String(extOffset)}`}, ${byteLength === null ? "length unknown" : `${String(byteLength)} bytes`}); external files are not opened.`,
    );
  } else if (rawDataOffset !== null && rawDataLength !== null) {
    dataOffset = rawDataOffset;
    fileOffset = rawDataOffset;
    byteLength = rawDataLength;
    byteLengthState = "declared";
    if (derivedBytesBig !== null && BigInt(rawDataLength) === derivedBytesBig) {
      storageValidation = "consistent";
    } else if (derivedBytesBig !== null) {
      limitations.push(
        `Initializer "${name}" raw_data length (${String(rawDataLength)} bytes) does not match derived element byte length (${derivedBytesBig.toString()} bytes).`,
      );
    }
  } else if (typedFields.size > 0) {
    const fieldList = [...typedFields].join(", ");
    if (derivedBytes !== null) {
      byteLength = derivedBytes;
      byteLengthState = "derived";
    }
    limitations.push(
      `Initializer "${name}" stores weights in typed protobuf field (${fieldList}) rather than raw_data; no raw byte file offset is available.`,
    );
  } else if (parameterCount === 0n) {
    byteLength = 0;
    byteLengthState = "derived";
    storageValidation = "consistent";
  }

  budget.charge(128 + name.length * 2 + dims.length * 16);
  return {
    tensor: {
      index,
      name,
      type: typeName,
      type_id: dataTypeId,
      shape: dims.map((d) => d.toString()),
      data_offset: dataOffset,
      file_offset: fileOffset,
      byte_length: byteLength,
      parameter_count: parameterCount.toString(),
      byte_length_state: byteLengthState,
      storage_validation: storageValidation,
      source_offset: sourceOffset,
      source_length: sourceLength,
      json_pointer: null,
    },
    external,
    limitations,
  };
};

export interface OnnxParsedArtifact {
  readonly format: "onnx";
  readonly version: number;
  readonly byte_order: null;
  readonly alignment: null;
  readonly tensor_data_offset: null;
  readonly metadata: ModelMetadata[];
  readonly tensors: ModelTensor[];
  readonly onnx: OnnxFacts;
  readonly limitations: string[];
  readonly header_length: number;
  readonly header_sha256: string;
  readonly sha256: string | null;
  readonly bytes_read: number;
}

interface ParsedGraph {
  readonly graphName: string | null;
  readonly inputs: OnnxFacts["inputs"];
  readonly outputs: OnnxFacts["outputs"];
  readonly operators: OnnxFacts["operators"];
  readonly externalInitializers: OnnxFacts["external_initializers"];
  readonly tensors: ModelTensor[];
  readonly limitations: string[];
}

const recordOperator = (
  operatorCounts: Map<string, Map<string, number>>,
  domain: string,
  opType: string,
  budget: ModelReportBudget,
): void => {
  if (opType === "") return;
  let byOp = operatorCounts.get(domain);
  if (byOp === undefined) {
    byOp = new Map();
    operatorCounts.set(domain, byOp);
  }
  const prev = byOp.get(opType);
  if (prev !== undefined) {
    byOp.set(opType, prev + 1);
    return;
  }
  budget.charge(64);
  byOp.set(opType, 1);
};

const parseGraph = async (
  stream: OnnxStream,
  end: number,
  budget: ModelReportBudget,
  signal?: AbortSignal,
): Promise<ParsedGraph> => {
  let graphName: string | null = null;
  const inputs: OnnxFacts["inputs"] = [];
  const outputs: OnnxFacts["outputs"] = [];
  const externalInitializers: OnnxFacts["external_initializers"] = [];
  const operatorCounts = new Map<string, Map<string, number>>();
  const tensors: ModelTensor[] = [];
  const seenTensorNames = new Set<string>();
  const limitations: string[] = [];
  let rowStep = 0;

  while (stream.position < end) {
    if (++rowStep % ROWS_PER_YIELD === 0) await yieldArtifactRead(signal);
    const itemOffset = stream.position;
    const gTag = await stream.readTag(end, "GraphProto");
    if (gTag === undefined) break;
    const { fieldNumber, wireType } = gTag;
    if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
      const nodeLen = await stream.readLength("GraphProto.node");
      const node = await parseNode(stream, stream.position + nodeLen, budget);
      recordOperator(operatorCounts, node.domain, node.opType, budget);
    } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
      graphName = await stream.readString("GraphProto.name", budget);
    } else if (fieldNumber === 5 && wireType === WIRE_LENGTH_DELIMITED) {
      const initLen = await stream.readLength("GraphProto.initializer");
      const initEnd = stream.position + initLen;
      const parsed = await parseInitializer(
        stream,
        tensors.length,
        itemOffset,
        initEnd - itemOffset,
        initEnd,
        budget,
      );
      if (seenTensorNames.has(parsed.tensor.name)) {
        rejectModel(`Duplicate ONNX initializer name "${parsed.tensor.name}"`, {
          offset: itemOffset,
          field: "GraphProto.initializer",
        });
      }
      seenTensorNames.add(parsed.tensor.name);
      tensors.push(parsed.tensor);
      if (parsed.external !== undefined)
        externalInitializers.push(parsed.external);
      limitations.push(...parsed.limitations);
    } else if (fieldNumber === 11 && wireType === WIRE_LENGTH_DELIMITED) {
      const inLen = await stream.readLength("GraphProto.input");
      inputs.push(
        await parseValueInfo(
          stream,
          stream.position + inLen,
          "GraphProto.input",
          budget,
        ),
      );
    } else if (fieldNumber === 12 && wireType === WIRE_LENGTH_DELIMITED) {
      const outLen = await stream.readLength("GraphProto.output");
      outputs.push(
        await parseValueInfo(
          stream,
          stream.position + outLen,
          "GraphProto.output",
          budget,
        ),
      );
    } else {
      await stream.skipField(wireType, "GraphProto");
    }
  }
  if (stream.position !== end)
    rejectModel("ONNX submessage length mismatch in GraphProto", {
      offset: stream.position,
      field: "ModelProto.graph",
    });

  const operators: OnnxFacts["operators"] = [];
  for (const [opDomain, byOp] of operatorCounts) {
    for (const [opType, count] of byOp) {
      operators.push({ domain: opDomain, op_type: opType, count });
    }
  }
  operators.sort(
    (a, b) =>
      compareUtf16Strings(a.domain, b.domain) ||
      compareUtf16Strings(a.op_type, b.op_type),
  );
  return {
    graphName,
    inputs,
    outputs,
    operators,
    externalInitializers,
    tensors,
    limitations,
  };
};

export const readOnnxModel = async (
  file: FileHandle,
  size: number,
  full: boolean,
  budget: ModelReportBudget,
  signal?: AbortSignal,
): Promise<OnnxParsedArtifact> => {
  if (size === 0) throw notRecognized();
  const stream = new OnnxStream(file, size, signal);

  let irVersion: bigint | null = null;
  let producerName: string | null = null;
  let producerVersion: string | null = null;
  let domain: string | null = null;
  let modelVersion: string | null = null;
  let docString: string | null = null;
  let graph: ParsedGraph | undefined;
  let graphCount = 0;
  let confirmedOnnx = false;

  const opsets: OnnxFacts["opsets"] = [];
  const metadataByKey = new Map<string, ModelMetadata>();
  const limitations: string[] = [];

  try {
    let rowStep = 0;
    while (stream.position < size) {
      if (++rowStep % ROWS_PER_YIELD === 0) await yieldArtifactRead(signal);
      const entryOffset = stream.position;
      const tag = await stream.readTag(size, "ModelProto");
      if (tag === undefined) break;
      const { fieldNumber, wireType } = tag;
      if (fieldNumber === 1 && wireType === WIRE_VARINT) {
        irVersion = asInt64(await stream.readVarint("ModelProto.ir_version"));
        if (irVersion <= 0n) throw notRecognized();
      } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
        producerName = await stream.readString(
          "ModelProto.producer_name",
          budget,
        );
      } else if (fieldNumber === 3 && wireType === WIRE_LENGTH_DELIMITED) {
        producerVersion = await stream.readString(
          "ModelProto.producer_version",
          budget,
        );
      } else if (fieldNumber === 4 && wireType === WIRE_LENGTH_DELIMITED) {
        domain = await stream.readString("ModelProto.domain", budget);
      } else if (fieldNumber === 5 && wireType === WIRE_VARINT) {
        modelVersion = asInt64(
          await stream.readVarint("ModelProto.model_version"),
        ).toString();
      } else if (fieldNumber === 6 && wireType === WIRE_LENGTH_DELIMITED) {
        docString = await stream.readString("ModelProto.doc_string", budget);
      } else if (fieldNumber === 7 && wireType === WIRE_LENGTH_DELIMITED) {
        const graphLen = await stream.readLength("ModelProto.graph");
        const graphEnd = stream.position + graphLen;
        graphCount++;
        if (graphCount > 1)
          rejectModel("ONNX ModelProto contains multiple graphs", {
            offset: entryOffset,
            field: "ModelProto.graph",
          });
        if (irVersion !== null && irVersion > 0n) confirmedOnnx = true;
        graph = await parseGraph(stream, graphEnd, budget, signal);
        limitations.push(...graph.limitations);
      } else if (fieldNumber === 8 && wireType === WIRE_LENGTH_DELIMITED) {
        const opsetLen = await stream.readLength("ModelProto.opset_import");
        opsets.push(
          await parseOpsetImport(stream, stream.position + opsetLen, budget),
        );
        if (irVersion !== null && irVersion > 0n) confirmedOnnx = true;
      } else if (fieldNumber === 14 && wireType === WIRE_LENGTH_DELIMITED) {
        const propLen = await stream.readLength("ModelProto.metadata_props");
        const propEnd = stream.position + propLen;
        const { key, value } = await parseStringStringEntry(
          stream,
          propEnd,
          "ModelProto.metadata_props",
          budget,
        );
        budget.charge(64 + 2 * (key.length + value.length));
        if (metadataByKey.has(key)) {
          limitations.push(
            `Duplicate ONNX metadata_props key "${key}" kept last declaration.`,
          );
        }
        metadataByKey.set(key, {
          index: 0,
          key,
          type: "STRING",
          value,
          element_type: null,
          element_count: null,
          preview_complete: true,
          source_offset: entryOffset,
          source_length: propEnd - entryOffset,
          json_pointer: null,
        });
      } else {
        await stream.skipField(wireType, "ModelProto");
      }
    }
  } catch (cause) {
    if (
      !confirmedOnnx &&
      cause instanceof ParseFailureError &&
      cause.kind !== "limit"
    ) {
      throw notRecognized();
    }
    throw cause;
  }

  if (
    irVersion === null ||
    irVersion <= 0n ||
    graphCount !== 1 ||
    graph === undefined ||
    (irVersion >= 3n && opsets.length === 0)
  ) {
    throw notRecognized();
  }

  const version = toSafeCount(irVersion, "ModelProto.ir_version", 0);
  const metadata = [...metadataByKey.values()].map((row, index) => ({
    ...row,
    index,
  }));
  const hashes = await stream.finish(full);

  return {
    format: "onnx",
    version,
    byte_order: null,
    alignment: null,
    tensor_data_offset: null,
    metadata,
    tensors: graph.tensors,
    onnx: {
      producer_name: producerName,
      producer_version: producerVersion,
      domain,
      model_version: modelVersion,
      doc_string: docString,
      graph_name: graph.graphName,
      opsets,
      inputs: graph.inputs,
      outputs: graph.outputs,
      operators: graph.operators,
      external_initializers: graph.externalInitializers,
    },
    limitations: [...new Set(limitations)],
    header_length: stream.headerLength,
    ...hashes,
  };
};
