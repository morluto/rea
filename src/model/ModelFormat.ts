import { BinaryReader } from "../domain/binaryContainer.js";
import { Budget } from "../domain/budget.js";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
  unsupportedInput,
} from "../domain/parseFailure.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import type { JsonValue } from "../domain/jsonValue.js";

/** The ParseFailure format of GGUF, Safetensors, PyTorch and pickle model headers. */
export const MODEL_FORMAT = "model";

/** One retained scalar metadata value: the value, with absent tensor facts. */
export const scalarMetadata = (value: JsonValue) => ({
  value,
  element_type: null,
  element_count: null,
  complete: true,
});

/** A fixed model allowance refused the input; the limit name is its {@link ModelCapacityLimit}. */
export const modelCapacityFailure = (
  limit: ModelCapacityLimit,
  detail: string,
): ParseFailureError<"limit"> =>
  decodeLimit(MODEL_FORMAT, detail, {
    name: limit,
    maximum: modelCapacityLimits[limit].maximum,
  });

export function rejectModel(
  message: string,
  site?: { readonly offset?: number; readonly field?: string },
): never {
  throw malformedInput(MODEL_FORMAT, message, site);
}

/** How the first bytes frame the file; each reader owns the rest of its format. */
export type ModelContainer = "gguf" | "safetensors" | "pickle" | "zip";

const GGUF_MAGIC = Buffer.from("GGUF");
const ZIP_LOCAL_HEADER = Buffer.from([0x50, 0x4b, 3, 4]);

/**
 * Classify a model file from up to its first nine bytes. A safetensors length
 * prefix can begin like a pickle PROTO opcode (640 is 80 02 ...) or a ZIP
 * local header; a brace after an admissible length is safetensors, even if
 * the header is later truncated.
 */
export const classifyModelPrefix = (
  prefix: Buffer,
  size: number,
): ModelContainer => {
  const head = prefix.subarray(0, 4);
  if (head.equals(GGUF_MAGIC)) return "gguf";
  const protocol = prefix[1] ?? 0;
  const pickle = prefix[0] === 0x80 && protocol >= 2 && protocol <= 5;
  const zip = head.equals(ZIP_LOCAL_HEADER);
  if (!pickle && !zip) return "safetensors";
  if (size >= 9 && prefix.length >= 9) {
    const length = new BinaryReader(prefix, true, MODEL_FORMAT).word(0, 64);
    if (
      length !== 0n &&
      prefix[8] === 0x7b &&
      length <= BigInt(MODEL_HEADER_BYTES)
    )
      return "safetensors";
  }
  return pickle ? "pickle" : "zip";
};

/** A ZIP archive without PyTorch's record layout is another package format. */
export const rejectForeignZip = (detail: string): never => {
  throw unsupportedInput(
    MODEL_FORMAT,
    `${detail}; inspect_model_artifact reads GGUF, safetensors, PyTorch checkpoints and pickle streams`,
  );
};

// Shared header ceiling for GGUF and Safetensors. Safetensors counts declared
// JSON bytes after the eight-byte length prefix; GGUF counts the complete
// header. Retained rows and the serialized report have separate allowances.
export const MODEL_HEADER_BYTES = 100_000_000;
export const MODEL_REPORT_BYTES = 32 * 1024 * 1024;
export const MODEL_ARRAY_PREVIEW = 8;
export const MODEL_METADATA_NESTING = 32;
export const MODEL_JSON_NESTING = 32;

// Report and representation refusals run after decoded facts may already be
// retained as partial Evidence, so their recovery must not deny that record:
// the byte kind carries no such denial, and the narrowing keeps the partial
// facts usable without presenting them as a complete report.
const partialEvidenceNarrowing =
  "Use any partial Evidence returned with this refusal only for the facts decoded before the limit, and select a smaller complete model artifact when a complete report is needed.";

const modelCapacityLimits = {
  "header-bytes": {
    kind: "parser",
    unit: "bytes",
    narrowing: undefined,
    maximum: MODEL_HEADER_BYTES,
    legacyMaximumKey: "maximum_header_bytes",
    allowance: (maximum: number) =>
      `The model header allowance is ${maximum.toLocaleString("en-US")} bytes`,
  },
  "report-bytes": {
    kind: "bytes",
    unit: "bytes",
    narrowing: partialEvidenceNarrowing,
    maximum: MODEL_REPORT_BYTES,
    legacyMaximumKey: "maximum_report_bytes",
    allowance: (maximum: number) =>
      `The retained model report allowance is ${String(maximum)} bytes`,
  },
  "representation-bytes": {
    kind: "bytes",
    unit: "bytes",
    narrowing: partialEvidenceNarrowing,
    maximum: MODEL_REPORT_BYTES,
    legacyMaximumKey: "maximum_representation_bytes",
    allowance: (maximum: number) =>
      `The retained model representation allowance is ${String(maximum)} bytes`,
  },
  "exact-offset": {
    kind: "parser",
    unit: undefined,
    narrowing: undefined,
    maximum: Number.MAX_SAFE_INTEGER,
    legacyMaximumKey: "maximum_exact_offset",
    allowance: (maximum: number) =>
      `Exact host offset precision stops at ${String(maximum)}`,
  },
  "metadata-nesting": {
    kind: "parser",
    unit: "array frames",
    narrowing: undefined,
    maximum: MODEL_METADATA_NESTING,
    legacyMaximumKey: "maximum_array_frames",
    allowance: (maximum: number) =>
      `GGUF metadata nesting is limited to ${String(maximum)} array frames`,
  },
  "json-nesting": {
    kind: "parser",
    unit: "levels",
    narrowing: undefined,
    maximum: MODEL_JSON_NESTING,
    legacyMaximumKey: "maximum_json_depth",
    allowance: (maximum: number) =>
      `Safetensors JSON nesting is limited to ${String(maximum)} levels`,
  },
} as const;

type ModelCapacityLimit = keyof typeof modelCapacityLimits;

const isModelCapacityLimit = (name: string): name is ModelCapacityLimit =>
  Object.hasOwn(modelCapacityLimits, name);

/** The model parser supplies the enforced maximum and the original cause. */
export const modelCapacityConstraint = (operation: string, cause: unknown) => {
  if (!isParseLimit(cause, MODEL_FORMAT)) return undefined;
  const { name, maximum } = cause.failure.limit;
  if (!isModelCapacityLimit(name)) return undefined;
  const { allowance, kind, legacyMaximumKey, narrowing, unit } =
    modelCapacityLimits[name];
  return parseLimitConstraint(operation, "memory", cause, {
    legacyMaximumKey,
    ...fixedAllowanceOptions(allowance(maximum), kind, {
      limit: maximum,
      ...(unit === undefined ? {} : { unit }),
      ...(narrowing === undefined ? {} : { narrowing }),
    }),
  });
};

/** Charge representation growth before retaining rows or decoding long strings. */
export class ModelReportBudget {
  readonly #bytes = new Budget(MODEL_REPORT_BYTES);
  charge(bytes: number): void {
    this.#bytes.charge(bytes, () =>
      modelCapacityFailure(
        "representation-bytes",
        "Model facts exceed the 32 MiB retained representation budget. This release has no runtime override.",
      ),
    );
  }
}
