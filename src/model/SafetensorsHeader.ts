import { hasUnpairedSurrogate } from "../kernel/hasUnpairedSurrogate.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { parseJsonStringLiteral } from "../domain/jsonDuplicateMember.js";
import { escapeJsonPointerToken } from "../domain/jsonPointer.js";
import {
  compareUtf16Strings,
  sortRowsSteps,
} from "../domain/canonicalOrdering.js";
import { yieldArtifactRead } from "../resources/index.js";
import type {
  ModelMetadata,
  LocatedModelTensor,
  ModelArtifactPartial,
  ModelArtifactPartialTensor,
} from "../domain/model/modelArtifact.js";
import { ModelHeaderReader } from "./ModelHeaderReader.js";
import { unrecognizedInput, unsupportedInput } from "../domain/parseFailure.js";
import {
  MODEL_FORMAT,
  MODEL_JSON_NESTING,
  modelCapacityFailure,
  ModelReportBudget,
  rejectModel,
} from "./ModelFormat.js";
import { safetensorsBits } from "./ModelTensorTypes.js";

class JsonNumber {
  constructor(readonly raw: string) {}
}
type HeaderValue =
  | string
  | bigint
  | boolean
  | null
  | JsonNumber
  | HeaderValue[]
  | { [key: string]: HeaderValue };

class HeaderJson {
  #position = 0;
  #nodes = 0;
  constructor(
    readonly text: string,
    readonly budget: ModelReportBudget,
  ) {}
  #space(): void {
    const text = this.text;
    const len = text.length;
    while (this.#position < len) {
      const code = text.charCodeAt(this.#position);
      if (code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a)
        this.#position++;
      else break;
    }
  }
  #string(): string {
    const start = this.#position++;
    const text = this.text;
    const len = text.length;
    while (this.#position < len) {
      const code = text.charCodeAt(this.#position++);
      if (code === 0x5c) this.#position++;
      else if (code === 0x22) {
        const raw = text.slice(start, this.#position);
        this.budget.charge(6 * raw.length + 2);
        try {
          const value: unknown = parseJsonStringLiteral(raw);
          if (typeof value !== "string")
            return rejectModel("Invalid JSON string");
          if (raw.includes("\\u") && hasUnpairedSurrogate(value))
            rejectModel("Safetensors JSON contains an unpaired surrogate");
          return value;
        } catch (cause) {
          if (cause instanceof SyntaxError)
            rejectModel("Invalid safetensors JSON string");
          throw cause;
        }
      }
    }
    return rejectModel("Unterminated safetensors JSON string");
  }
  #requireDigits(): void {
    const start = this.#position;
    while (this.#position < this.text.length) {
      const digit = this.text.charCodeAt(this.#position);
      if (digit < 0x30 || digit > 0x39) break;
      this.#position++;
    }
    if (this.#position === start) rejectModel("Invalid safetensors JSON value");
  }
  #number(): bigint | JsonNumber {
    const text = this.text;
    const len = text.length;
    const start = this.#position;
    let isNonNegativeInt = true;
    if (this.#position < len && text.charCodeAt(this.#position) === 0x2d) {
      this.#position++;
      isNonNegativeInt = false;
    }
    if (text.charCodeAt(this.#position) === 0x30) this.#position++;
    else this.#requireDigits();
    if (this.#position < len && text.charCodeAt(this.#position) === 0x2e) {
      isNonNegativeInt = false;
      this.#position++;
      this.#requireDigits();
    }
    if (this.#position < len) {
      const exp = text.charCodeAt(this.#position);
      if (exp === 0x65 || exp === 0x45) {
        isNonNegativeInt = false;
        this.#position++;
        if (this.#position < len) {
          const sign = text.charCodeAt(this.#position);
          if (sign === 0x2b || sign === 0x2d) this.#position++;
        }
        this.#requireDigits();
      }
    }
    const numeric = text.slice(start, this.#position);
    if (isNonNegativeInt) {
      if (numeric.length > 20) return new JsonNumber(numeric);
      const integer = BigInt(numeric);
      if (integer <= 0xffffffffffffffffn) return integer;
    }
    return new JsonNumber(numeric);
  }
  #key(previous?: Readonly<Record<string, HeaderValue>>): string {
    if (this.text[this.#position] !== '"')
      rejectModel("Expected safetensors JSON object key");
    const key = this.#string();
    if (previous !== undefined && Object.hasOwn(previous, key))
      rejectModel(`Duplicate safetensors JSON key ${key}`);
    this.#space();
    if (this.text[this.#position++] !== ":")
      rejectModel("Expected safetensors JSON colon");
    return key;
  }
  *read(): Generator<void, HeaderValue> {
    this.#space();
    if (this.text[this.#position] !== "{")
      rejectModel("Safetensors header must begin with a JSON object");
    type Frame =
      | {
          readonly kind: "object";
          readonly value: { [key: string]: HeaderValue };
          key: string;
        }
      | { readonly kind: "array"; readonly value: HeaderValue[] };
    const stack: Frame[] = [];
    let root: HeaderValue | undefined;
    parseValue: while (true) {
      if (++this.#nodes % 4096 === 0) yield;
      this.#space();
      this.budget.charge(64);
      if (stack.length > MODEL_JSON_NESTING)
        throw modelCapacityFailure(
          "json-nesting",
          `Safetensors JSON nesting exceeds ${String(MODEL_JSON_NESTING)} levels`,
        );
      const c = this.text[this.#position];
      let value: HeaderValue;
      if (c === "{" || c === "[") {
        this.#position++;
        const close = c === "{" ? "}" : "]";
        this.#space();
        if (this.text[this.#position] === close) {
          this.#position++;
          value =
            c === "{"
              ? (Object.create(null) as { [key: string]: HeaderValue })
              : [];
        } else if (c === "{") {
          const object = Object.create(null) as { [key: string]: HeaderValue };
          stack.push({ kind: "object", value: object, key: this.#key() });
          continue parseValue;
        } else {
          stack.push({ kind: "array", value: [] });
          continue parseValue;
        }
      } else if (c === '"') {
        value = this.#string();
      } else if (this.text.startsWith("null", this.#position)) {
        this.#position += 4;
        value = null;
      } else if (this.text.startsWith("true", this.#position)) {
        this.#position += 4;
        value = true;
      } else if (this.text.startsWith("false", this.#position)) {
        this.#position += 5;
        value = false;
      } else {
        value = this.#number();
      }
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!;
        if (frame.kind === "object") frame.value[frame.key] = value;
        else frame.value.push(value);
        this.#space();
        const next = this.text[this.#position++];
        const close = frame.kind === "object" ? "}" : "]";
        if (next === close) {
          stack.pop();
          value = frame.value;
          continue;
        }
        if (next !== ",") rejectModel("Invalid safetensors JSON container");
        if (frame.kind === "object") {
          this.#space();
          frame.key = this.#key(frame.value);
        }
        continue parseValue;
      }
      root = value;
      break;
    }
    this.#space();
    if (this.#position !== this.text.length)
      rejectModel("Trailing non-whitespace safetensors header bytes");
    return root;
  }
}

const objectOf = (
  value: HeaderValue | undefined,
): { [key: string]: HeaderValue } => {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof JsonNumber
  )
    return rejectModel("Expected safetensors header object");
  return value;
};
const integersOf = (value: HeaderValue | undefined): bigint[] => {
  if (
    !Array.isArray(value) ||
    !value.every((item): item is bigint => typeof item === "bigint")
  )
    return rejectModel("Expected safetensors integer array");
  return value;
};
const SAFETENSORS_LENGTH_PREFIX_BYTES = 8;
const SAFETENSORS_ROWS_PER_YIELD = 128;

const safetensorsRowCheckpoint = (signal: AbortSignal | undefined) => {
  if (signal === undefined) return undefined;
  let examined = 0;
  return () => ++examined % SAFETENSORS_ROWS_PER_YIELD === 0;
};

const notModelHeader = () =>
  unrecognizedInput(
    MODEL_FORMAT,
    "File does not contain a GGUF or safetensors header",
  );

const finishReadSteps = async <T>(
  steps: Generator<void, T>,
  signal: AbortSignal | undefined,
): Promise<T> => {
  let step = steps.next();
  while (!step.done) {
    await yieldArtifactRead(signal);
    step = steps.next();
  }
  return step.value;
};

const readHeaderObject = async (
  text: string,
  budget: ModelReportBudget,
  signal: AbortSignal | undefined,
) =>
  objectOf(await finishReadSteps(new HeaderJson(text, budget).read(), signal));

const declaredCountOf = (value: HeaderValue | undefined): string | null => {
  if (typeof value === "bigint") return value.toString();
  return typeof value === "string" &&
    /^(?:0|[1-9][0-9]{0,19})$/u.test(value) &&
    BigInt(value) <= 0xffffffffffffffffn
    ? value
    : null;
};

type SafetensorsIndexProgress = {
  readonly metadata: ModelMetadata[];
  onMappingsStart(limitations: readonly string[]): void;
};

export const readSafetensorsIndex = async (
  reader: ModelHeaderReader,
  progress: SafetensorsIndexProgress,
) => {
  const budget = new ModelReportBudget();
  reader.guarantee(reader.size);
  budget.charge(2 * reader.size);
  const bytes = await reader.take(reader.size);
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "preserve");
  } catch (cause) {
    if (cause instanceof TypeError)
      rejectModel("Safetensors index is not valid UTF-8");
    throw cause;
  }
  const { signal } = reader;
  const root = await readHeaderObject(text, budget, signal);
  if (!Object.hasOwn(root, "weight_map"))
    throw unrecognizedInput(MODEL_FORMAT, "JSON has no safetensors weight_map");
  const weights = objectOf(root.weight_map);
  const { total_size: size, total_parameters: parameters } =
    root.metadata === undefined ? {} : objectOf(root.metadata);
  if (size !== undefined && typeof size !== "bigint")
    return rejectModel(
      "metadata.total_size must be an unsigned 64-bit integer",
    );
  const declaredParameters = declaredCountOf(parameters);
  const limitations = [
    "Only the selected index was read. Shard names, total size and total parameters are declarations. Counts group exact reference strings. No shard files, tensor ranges or weights were verified.",
    ...(parameters !== undefined && declaredParameters === null
      ? [
          "metadata.total_parameters is not an unsigned 64-bit integer, so its value was omitted.",
        ]
      : []),
  ];
  progress.onMappingsStart(limitations);
  const { metadata } = progress;
  const checkpoint = safetensorsRowCheckpoint(signal);
  const counts = new Map<string, number>();
  const add = (key: string, value: string | number, pointer: string | null) => {
    budget.charge(256 + 2 * key.length + 2 * (pointer?.length ?? 0));
    metadata.push({
      index: metadata.length,
      key,
      value,
      type: pointer === null ? "SHARD_TENSOR_COUNT" : "SHARD_REFERENCE",
      element_type: null,
      element_count: null,
      preview_complete: true,
      source_offset: 0,
      source_length: reader.size,
      json_pointer: pointer,
    });
  };
  for (const name of Object.keys(weights)) {
    if (checkpoint?.()) await yieldArtifactRead(signal);
    const shard = weights[name];
    if (!name.trim() || typeof shard !== "string" || !shard.trim())
      return rejectModel(
        "weight_map requires nonempty tensor names and shard strings",
      );
    if (!shard.endsWith(".safetensors"))
      throw unsupportedInput(
        MODEL_FORMAT,
        "Only safetensors shard references are supported",
      );
    counts.set(shard, (counts.get(shard) ?? 0) + 1);
    add(
      `weight_map.${name}`,
      shard,
      `/weight_map/${escapeJsonPointerToken(name)}`,
    );
  }
  const tensor_count = metadata.length;
  if (tensor_count === 0)
    rejectModel("weight_map must contain a tensor mapping");
  for (const [shard, count] of counts) {
    if (checkpoint?.()) await yieldArtifactRead(signal);
    add(`shard_counts.${shard}`, count, null);
  }
  return {
    version: null,
    byte_order: null,
    alignment: null,
    tensor_data_offset: null,
    metadata,
    tensors: [] as LocatedModelTensor[],
    shard_index: {
      tensor_count,
      shard_count: counts.size,
      declared_total_size: size?.toString() ?? null,
      declared_total_parameters: declaredParameters,
    },
    limitations,
  };
};

type SafetensorsDeclaration = ModelArtifactPartialTensor & {
  byte_length: number;
};

const safetensorsParameters = (
  shape: readonly bigint[],
  bits: number | undefined,
  bytes: bigint,
): bigint | string => {
  let parameters = 1n;
  for (const dimension of shape) {
    parameters *= dimension;
    if (parameters > 0xffffffffffffffffn)
      return "parameter count overflows uint64";
  }
  if (bits !== undefined && parameters * BigInt(bits) !== bytes * 8n)
    return "byte length does not match dtype and shape";
  return parameters;
};

function* checkSafetensorsRanges(
  tensors: readonly SafetensorsDeclaration[],
  dataBytes: number,
  checkpoint: (() => boolean) | undefined,
): Generator<void, void> {
  const ordered = yield* sortRowsSteps(
    [...tensors],
    (a, b) => a.data_offset - b.data_offset || a.byte_length - b.byte_length,
    checkpoint,
  );
  let end = 0;
  for (const tensor of ordered) {
    if (checkpoint?.()) yield;
    if (tensor.data_offset !== end)
      rejectModel(
        `Safetensors data ${tensor.data_offset < end ? "overlap" : "gap"} before ${tensor.name}: expected ${String(end)}, observed ${String(tensor.data_offset)}`,
      );
    end = tensor.data_offset + tensor.byte_length;
  }
  if (end !== dataBytes)
    rejectModel(
      `Safetensors unindexed trailing data: ${String(dataBytes - end)} bytes`,
    );
}

type SafetensorsProgress = Pick<
  ModelArtifactPartial,
  | "metadata"
  | "tensor_declarations"
  | "coverage"
  | "byte_order"
  | "declared_tensor_count"
  | "declared_metadata_count"
>;

export const readSafetensorsHeader = async (
  reader: ModelHeaderReader,
  progress?: SafetensorsProgress,
): Promise<{
  version: null;
  byte_order: "little";
  alignment: null;
  tensor_data_offset: number;
  metadata: ModelMetadata[];
  tensors: LocatedModelTensor[];
  limitations: string[];
}> => {
  const budget = new ModelReportBudget();
  if (reader.size <= SAFETENSORS_LENGTH_PREFIX_BYTES) throw notModelHeader();
  const prefix = await reader.take(SAFETENSORS_LENGTH_PREFIX_BYTES);
  reader.excludeSafetensorsLengthPrefix();
  const length = new BinaryReader(prefix, true, "safetensors").word(0, 64);
  const brace = length === 0n ? undefined : (await reader.take(1))[0];
  if (brace !== 0x7b) throw notModelHeader();
  reader.requireFileExtent(8, length, { offset: 0, field: "header" });
  const size = Number(length);
  reader.guarantee(size - 1);
  budget.charge(2 * size);
  let text: string;
  try {
    text = "{" + decodeStrictUtf8(await reader.take(size - 1), "preserve");
  } catch (cause) {
    if (cause instanceof TypeError)
      rejectModel("Safetensors header is not valid UTF-8");
    throw cause;
  }
  const { signal } = reader;
  const root = await readHeaderObject(text, budget, signal);
  const checkpoint = safetensorsRowCheckpoint(signal);
  const source = { source_offset: 8, source_length: size };
  const metadata = progress?.metadata ?? [];
  if (progress) {
    progress.byte_order = "little";
    progress.coverage.metadata = "partial";
  }
  const hasMetadata = Object.hasOwn(root, "__metadata__");
  if (hasMetadata && root.__metadata__ !== null) {
    const entries = objectOf(root.__metadata__);
    for (const key of Object.keys(entries)) {
      if (checkpoint?.()) await yieldArtifactRead(signal);
      const value = entries[key];
      if (typeof value !== "string")
        rejectModel("Safetensors __metadata__ values must be strings");
      metadata.push({
        index: metadata.length,
        key,
        type: "STRING",
        value,
        element_type: null,
        element_count: null,
        preview_complete: true,
        ...source,
        json_pointer: `/__metadata__/${escapeJsonPointerToken(key)}`,
      });
    }
  }
  const declarations: SafetensorsDeclaration[] = [];
  const unknownTypes = new Set<string>();
  const tensor_data_offset = 8 + size;
  const keys = Object.keys(root);
  const tensorCount = keys.length - Number(hasMetadata);
  if (progress) {
    progress.tensor_declarations = declarations;
    progress.declared_metadata_count = metadata.length;
    progress.declared_tensor_count = tensorCount;
    progress.coverage.metadata = "complete";
    progress.coverage.tensors = "partial";
  }
  budget.charge(tensorCount * 512);
  const names = await finishReadSteps(
    sortRowsSteps(keys, compareUtf16Strings, checkpoint),
    signal,
  );
  for (const name of names) {
    if (name === "__metadata__") continue;
    if (checkpoint?.()) await yieldArtifactRead(signal);
    const entry = objectOf(root[name]);
    if (
      !Object.hasOwn(entry, "dtype") ||
      !Object.hasOwn(entry, "shape") ||
      !Object.hasOwn(entry, "data_offsets")
    )
      rejectModel(
        `Safetensors tensor ${name} must declare dtype, shape and data_offsets`,
      );
    const type = entry.dtype;
    if (typeof type !== "string")
      rejectModel(`Safetensors tensor ${name} dtype must be a string`);
    const shape = integersOf(entry.shape);
    const offsets = integersOf(entry.data_offsets);
    if (offsets.length !== 2)
      rejectModel(`Safetensors tensor ${name} requires two data offsets`);
    const rawStart = offsets[0] ?? 0n;
    const rawEnd = offsets[1] ?? 0n;
    if (rawStart < 0n || rawEnd < rawStart)
      rejectModel(`Safetensors tensor ${name} has an invalid data range`);
    const bits = safetensorsBits(type);
    const length = rawEnd - rawStart;
    const parameters = safetensorsParameters(shape, bits, length);
    if (
      typeof parameters === "bigint" &&
      rawEnd <= BigInt(Number.MAX_SAFE_INTEGER - tensor_data_offset)
    )
      declarations.push({
        index: declarations.length,
        name,
        type,
        type_id: null,
        shape: shape.map(String),
        data_offset: Number(rawStart),
        file_offset: null,
        byte_length: Number(length),
        parameter_count: parameters.toString(),
        byte_length_state: "declared",
        storage_validation: "not-established",
        ...source,
        json_pointer: `/${escapeJsonPointerToken(name)}`,
      });
    reader.requireFileExtent(tensor_data_offset, rawEnd, {
      offset: tensor_data_offset,
      field: `tensors.${name}.data_offsets`,
    });
    if (typeof parameters === "string")
      rejectModel(`Safetensors tensor ${name} ${parameters}`);
    if (bits === undefined) unknownTypes.add(type);
    declarations.at(-1)!.file_offset = tensor_data_offset + Number(rawStart);
  }
  await finishReadSteps(
    checkSafetensorsRanges(
      declarations,
      reader.size - tensor_data_offset,
      checkpoint,
    ),
    signal,
  );
  const tensors: LocatedModelTensor[] = [];
  for (const row of declarations) {
    if (checkpoint?.()) await yieldArtifactRead(signal);
    tensors.push({
      ...row,
      file_offset: row.file_offset!,
      storage_validation: unknownTypes.has(row.type) ? "unknown" : "consistent",
    });
  }
  return {
    version: null,
    byte_order: "little",
    alignment: null,
    tensor_data_offset,
    metadata,
    tensors,
    limitations:
      unknownTypes.size === 0
        ? []
        : [
            `Unknown tensor types prevent storage-size validation: ${[...unknownTypes].join(", ")}`,
          ],
  };
};
