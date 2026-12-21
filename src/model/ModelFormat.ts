import { BinaryReader } from "../domain/binaryContainer.js";
import { Budget } from "../domain/budget.js";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
  truncatedInput,
  unsupportedInput,
} from "../domain/parseFailure.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import type { JsonValue } from "../domain/jsonValue.js";

export const MODEL_FORMAT = "model";

export const scalarMetadata = (value: JsonValue) => ({
  value,
  element_type: null,
  element_count: null,
  complete: true,
});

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

export type ModelContainer =
  | "gguf"
  | "safetensors"
  | "safetensors-index"
  | "pickle"
  | "zip";

const GGUF_MAGIC = Buffer.from("GGUF");
const ZIP_LOCAL_HEADER = Buffer.from([0x50, 0x4b, 3, 4]);

const endsInsideGgufMagic = (head: Buffer, size: number): boolean =>
  size > 0 &&
  size < GGUF_MAGIC.length &&
  head.equals(GGUF_MAGIC.subarray(0, size));

export const classifyModelPrefix = (
  prefix: Buffer,
  size: number,
): ModelContainer => {
  const head = prefix.subarray(0, 4);
  if (head.equals(GGUF_MAGIC) || endsInsideGgufMagic(head, size)) return "gguf";
  const protocol = prefix[1] ?? 0;
  const pickle =
    prefix[0] === 0x80 &&
    (prefix.length < 2 || (protocol >= 2 && protocol <= 5));
  const zip = head.equals(ZIP_LOCAL_HEADER);
  if (!pickle && !zip) {
    rejectCutZipSignature(head, size);
    if (
      size > 0 &&
      !prefix.includes(0) &&
      /^[\t\n\r ]*(?:\{|$)/u.test(prefix.toString("latin1"))
    )
      return "safetensors-index";
    return "safetensors";
  }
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

const rejectCutZipSignature = (head: Buffer, size: number): void => {
  if (
    size === 0 ||
    size >= ZIP_LOCAL_HEADER.length ||
    !head.equals(ZIP_LOCAL_HEADER.subarray(0, size))
  )
    return;
  throw truncatedInput(
    MODEL_FORMAT,
    "File ends inside the four-byte ZIP local header signature.",
    {
      offset: 0,
      field: "header",
      extent: {
        availableBytes: size,
        requiredBytes: ZIP_LOCAL_HEADER.length,
      },
    },
  );
};

export const rejectForeignZip = (detail: string): never => {
  throw unsupportedInput(
    MODEL_FORMAT,
    `${detail}; inspect_model_artifact reads GGUF, safetensors files and shard indexes, PyTorch checkpoints and pickle streams`,
  );
};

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
