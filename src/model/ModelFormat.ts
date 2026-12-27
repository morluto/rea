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
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import {
  isModelArtifactBudget,
  MODEL_ARTIFACT_BUDGETS,
  modelArtifactBudgetLimit,
} from "../domain/model/modelArtifactQuery.js";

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
    if (!prefix.includes(0) && /^[\t\n\r ]*\{/u.test(prefix.toString("latin1")))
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
export const MODEL_ARRAY_PREVIEW = 8;
export const MODEL_METADATA_NESTING = 32;
export const MODEL_JSON_NESTING = 32;

const modelCapacityLimits = {
  "header-bytes": {
    kind: "parser",
    unit: "bytes",
    maximum: MODEL_HEADER_BYTES,
    legacyMaximumKey: "maximum_header_bytes",
    allowance: (maximum: number) =>
      `The model header allowance is ${maximum.toLocaleString("en-US")} bytes`,
  },
  "exact-offset": {
    kind: "parser",
    unit: undefined,
    maximum: Number.MAX_SAFE_INTEGER,
    legacyMaximumKey: "maximum_exact_offset",
    allowance: (maximum: number) =>
      `Exact host offset precision stops at ${String(maximum)}`,
  },
  "metadata-nesting": {
    kind: "parser",
    unit: "array frames",
    maximum: MODEL_METADATA_NESTING,
    legacyMaximumKey: "maximum_array_frames",
    allowance: (maximum: number) =>
      `GGUF metadata nesting is limited to ${String(maximum)} array frames`,
  },
  "json-nesting": {
    kind: "parser",
    unit: "levels",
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
  const { allowance, kind, legacyMaximumKey, unit } = modelCapacityLimits[name];
  return parseLimitConstraint(operation, "memory", cause, {
    legacyMaximumKey,
    ...fixedAllowanceOptions(allowance(maximum), kind, {
      limit: maximum,
      ...(unit === undefined ? {} : { unit }),
    }),
  });
};

export const modelBudgetConstraint = (operation: string, cause: unknown) => {
  if (!isParseLimit(cause, MODEL_FORMAT)) return undefined;
  const { name, maximum } = cause.failure.limit;
  if (!isModelArtifactBudget(name)) return undefined;
  return parseLimitConstraint(
    operation,
    name === "max_report_bytes" ? "memory" : "capacity",
    cause,
    {
      legacyMaximumKey: name,
      retryable: false,
      limit: modelArtifactBudgetLimit(name, maximum),
    },
  );
};

export class ModelReportBudget {
  readonly #bytes: Budget;
  constructor(
    readonly maximum: number = MODEL_ARTIFACT_BUDGETS.max_report_bytes
      .default_value,
  ) {
    this.#bytes = new Budget(maximum);
  }

  charge(bytes: number): void {
    this.#bytes.charge(bytes, () =>
      this.exceeded("Decoded model declarations need more memory than"),
    );
  }

  fits(report: JsonValue): boolean {
    return jsonValueByteLength(report, this.maximum) <= this.maximum;
  }

  exceeded(
    subject: string,
    options?: ErrorOptions,
  ): ParseFailureError<"limit"> {
    return decodeLimit(
      MODEL_FORMAT,
      `${subject} max_report_bytes (${String(this.maximum)}) allows.`,
      { name: "max_report_bytes", maximum: this.maximum },
      options,
    );
  }
}
