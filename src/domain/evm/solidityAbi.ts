import { createHash } from "node:crypto";

import { z } from "zod";

import { isRecord } from "../../kernel/isRecord.js";
import { parseJsonWithDuplicatePolicy } from "../jsonDuplicateMember.js";
import { err, ok, type Result } from "../result.js";

const WORD_BYTES = 32;
const MAX_TYPE_DEPTH = 64;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

interface AbiTypeLayout {
  readonly canonical: string;
  readonly dynamic: boolean;
  readonly headBytes: number;
}

export type AbiType = AbiTypeLayout &
  (
    | { readonly kind: "uint" | "int"; readonly bits: number }
    | { readonly kind: "fixed-bytes"; readonly size: number }
    | {
        readonly kind: "address" | "bool" | "function" | "bytes" | "string";
      }
    | { readonly kind: "tuple"; readonly components: readonly AbiParameter[] }
    | {
        readonly kind: "array";
        readonly element: AbiType;
        readonly length: number | null;
      }
  );

export interface AbiParameter {
  readonly key: string;
  readonly type: AbiType;
}

export interface AbiEventParameter extends AbiParameter {
  readonly indexed: boolean;
}

interface AbiItemIdentity {
  readonly abiIndex: number;
  readonly name: string;
  readonly signature: string;
}

export type AbiItem = AbiItemIdentity &
  (
    | {
        readonly kind: "function";
        readonly selector: string;
        readonly inputs: readonly AbiParameter[];
        readonly outputs: Parsed<readonly AbiParameter[]>;
      }
    | {
        readonly kind: "error";
        readonly selector: string;
        readonly inputs: readonly AbiParameter[];
      }
    | {
        readonly kind: "event";
        readonly topic0: string | null;
        readonly inputs: readonly AbiEventParameter[];
      }
  );

const abiRejectionReasonSchema = z.enum([
  "malformed_entry",
  "unknown_type",
  "unsupported_type",
  "zero_size_type",
  "type_size_out_of_range",
  "type_nesting_too_deep",
]);
type AbiRejectionReason = z.output<typeof abiRejectionReasonSchema>;

export const abiRejectionSchema = z.strictObject({
  index: z.int().nonnegative(),
  part: z.enum(["entry", "outputs"]),
  reason: abiRejectionReasonSchema,
  type: z.string().nullable(),
});
type AbiRejection = z.output<typeof abiRejectionSchema>;

export const solidityAbiShapeSchema = z.enum([
  "array",
  "artifact",
  "solc-metadata",
]);

export interface SolidityAbi {
  readonly shape: z.output<typeof solidityAbiShapeSchema>;
  readonly entries: number;
  readonly items: readonly AbiItem[];
  readonly rejected: AbiRejection[];
}

export type SolidityAbiFailure =
  | "invalid_json"
  | "duplicate_json_member"
  | "unrecognized_shape"
  | "ambiguous_shape";

type Rejected = Pick<AbiRejection, "reason" | "type">;
type Parsed<T> = Result<T, Rejected>;

const reject = (reason: AbiRejectionReason, type: string | null = null) =>
  err<Rejected>({ reason, type });

const keccak256 = (text: string): string =>
  `0x${createHash("keccak-256").update(text).digest("hex")}`;

export const keccak256Available = (): boolean => {
  try {
    keccak256("");
    return true;
  } catch {
    return false;
  }
};

export const abiSelector = (signature: string): string =>
  keccak256(signature).slice(0, 10);

const wordLayout = (canonical: string, dynamic = false): AbiTypeLayout => ({
  canonical,
  dynamic,
  headBytes: WORD_BYTES,
});

const parseElementaryType = (type: string): Parsed<AbiType> => {
  switch (type) {
    case "address":
    case "bool":
    case "function":
      return ok({ kind: type, ...wordLayout(type) });
    case "bytes":
    case "string":
      return ok({ kind: type, ...wordLayout(type, true) });
    default:
      break;
  }
  const [, family, digits] =
    /^(uint|int|bytes)([1-9]\d{0,2})$/.exec(type) ?? [];
  const width = Number(digits);
  if (family === "bytes" && width <= WORD_BYTES)
    return ok({ kind: "fixed-bytes", size: width, ...wordLayout(type) });
  if (
    (family === "uint" || family === "int") &&
    width <= 256 &&
    width % 8 === 0
  )
    return ok({ kind: family, bits: width, ...wordLayout(type) });
  return reject(
    /^u?fixed(?:\d+x\d+)?$/.test(type) ? "unsupported_type" : "unknown_type",
    type,
  );
};

const abiTupleHeadBytes = (parameters: readonly AbiParameter[]): number =>
  parameters.reduce((total, { type }) => total + type.headBytes, 0);

export const abiTupleSignature = (
  parameters: readonly AbiParameter[],
): string => `(${parameters.map(({ type }) => type.canonical).join(",")})`;

const arrayType = (
  element: AbiType,
  length: number | null,
  source: string,
): Parsed<AbiType> => {
  if (length === 0) return reject("zero_size_type", source);
  const dynamic = length === null || element.dynamic;
  const staticBytes = (length ?? 1) * element.headBytes;
  if (!Number.isSafeInteger(staticBytes))
    return reject("type_size_out_of_range", source);
  return ok({
    kind: "array",
    element,
    length,
    canonical: `${element.canonical}[${length === null ? "" : String(length)}]`,
    dynamic,
    headBytes: dynamic ? WORD_BYTES : staticBytes,
  });
};

const parseType = (
  source: string,
  components: unknown,
  depth: number,
): Parsed<AbiType> => {
  const [, base = "", suffix = ""] = /^([^[]*)(.*)$/s.exec(source) ?? [];
  const dimensions = suffix.match(/\[(?:0|[1-9]\d*)?\]/g) ?? [];
  if (dimensions.join("") !== suffix) return reject("unknown_type", source);
  const elementDepth = depth + dimensions.length;
  if (elementDepth > MAX_TYPE_DEPTH)
    return reject("type_nesting_too_deep", source);
  let parsed =
    base === "tuple"
      ? parseTuple(source, components, elementDepth)
      : parseElementaryType(base);
  for (const dimension of dimensions) {
    if (!parsed.ok) return parsed;
    const digits = dimension.slice(1, -1);
    parsed = arrayType(
      parsed.value,
      digits === "" ? null : Number(digits),
      source,
    );
  }
  return parsed;
};

const parseTuple = (
  source: string,
  components: unknown,
  depth: number,
): Parsed<AbiType> => {
  const parsed = parseParameters(components, depth + 1);
  if (!parsed.ok) return parsed;
  if (parsed.value.length === 0) return reject("zero_size_type", source);
  const dynamic = parsed.value.some(({ type }) => type.dynamic);
  const staticBytes = abiTupleHeadBytes(parsed.value);
  if (!Number.isSafeInteger(staticBytes))
    return reject("type_size_out_of_range", source);
  return ok({
    kind: "tuple",
    components: parsed.value,
    canonical: abiTupleSignature(parsed.value),
    dynamic,
    headBytes: dynamic ? WORD_BYTES : staticBytes,
  });
};

const parseParameters = (
  value: unknown,
  depth = 0,
): Parsed<readonly AbiParameter[]> => {
  if (!Array.isArray(value)) return reject("malformed_entry");
  const parameters: AbiParameter[] = [];
  const names = new Set<string>();
  for (const [index, item] of (value as readonly unknown[]).entries()) {
    if (!isRecord(item) || typeof item["type"] !== "string")
      return reject("malformed_entry");
    const name = item["name"] ?? "";
    if (typeof name !== "string") return reject("malformed_entry");
    const type = parseType(item["type"], item["components"], depth);
    if (!type.ok) return type;
    const positional = !IDENTIFIER.test(name) || names.has(name);
    names.add(name);
    parameters.push({
      key: positional ? String(index) : name,
      type: type.value,
    });
  }
  return Number.isSafeInteger(abiTupleHeadBytes(parameters))
    ? ok(parameters)
    : reject("type_size_out_of_range");
};

const parseEvent = (
  entry: Record<string, unknown>,
  identity: AbiItemIdentity,
  inputs: readonly AbiParameter[],
): Parsed<AbiItem> => {
  const anonymous = entry["anonymous"] ?? false;
  if (typeof anonymous !== "boolean") return reject("malformed_entry");
  const sources = entry["inputs"] as readonly Record<string, unknown>[];
  const parameters: AbiEventParameter[] = [];
  for (const [index, input] of inputs.entries()) {
    const indexed = sources[index]?.["indexed"];
    if (typeof indexed !== "boolean") return reject("malformed_entry");
    parameters.push({ ...input, indexed });
  }
  return ok({
    kind: "event",
    ...identity,
    topic0: anonymous ? null : keccak256(identity.signature),
    inputs: parameters,
  });
};

const parseEntry = (
  entry: unknown,
  abiIndex: number,
): Parsed<AbiItem | undefined> => {
  if (!isRecord(entry)) return reject("malformed_entry");
  const kind = entry["type"] ?? "function";
  if (kind === "constructor" || kind === "receive" || kind === "fallback")
    return ok(undefined);
  if (kind !== "function" && kind !== "error" && kind !== "event")
    return reject("malformed_entry");
  const name = entry["name"];
  if (typeof name !== "string" || !IDENTIFIER.test(name))
    return reject("malformed_entry");
  const inputs = parseParameters(entry["inputs"]);
  if (!inputs.ok) return inputs;
  const signature = `${name}${abiTupleSignature(inputs.value)}`;
  const identity = { abiIndex, name, signature };
  if (kind === "event") return parseEvent(entry, identity, inputs.value);
  const callable = {
    ...identity,
    selector: abiSelector(signature),
    inputs: inputs.value,
  };
  if (kind === "error") return ok({ kind, ...callable });
  return ok({
    kind,
    ...callable,
    outputs: parseParameters(entry["outputs"] ?? []),
  });
};

const selectAbi = (
  value: unknown,
): Result<
  { readonly shape: SolidityAbi["shape"]; readonly abi: readonly unknown[] },
  SolidityAbiFailure
> => {
  if (Array.isArray(value)) return ok({ shape: "array", abi: value });
  if (!isRecord(value)) return err("unrecognized_shape");
  const artifact = value["abi"];
  const metadata = isRecord(value["output"])
    ? value["output"]["abi"]
    : undefined;
  if (Array.isArray(artifact))
    return Array.isArray(metadata)
      ? err("ambiguous_shape")
      : ok({ shape: "artifact", abi: artifact });
  return Array.isArray(metadata)
    ? ok({ shape: "solc-metadata", abi: metadata })
    : err("unrecognized_shape");
};

export const parseSolidityAbi = (
  text: string,
): Result<SolidityAbi, SolidityAbiFailure> => {
  const json = parseJsonWithDuplicatePolicy(text, "reject");
  if (!json.ok)
    return err(
      json.duplicate === undefined ? "invalid_json" : "duplicate_json_member",
    );
  const selected = selectAbi(json.value);
  if (!selected.ok) return selected;
  const { shape, abi } = selected.value;
  const items: AbiItem[] = [];
  const rejected: AbiRejection[] = [];
  for (const [index, entry] of abi.entries()) {
    const parsed = parseEntry(entry, index);
    if (!parsed.ok) {
      rejected.push({ index, part: "entry", ...parsed.error });
      continue;
    }
    const item = parsed.value;
    if (item === undefined) continue;
    items.push(item);
    if (item.kind === "function" && !item.outputs.ok)
      rejected.push({ index, part: "outputs", ...item.outputs.error });
  }
  return ok({ shape, entries: abi.length, items, rejected });
};
