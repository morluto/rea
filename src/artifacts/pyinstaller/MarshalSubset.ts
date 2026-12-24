import { err, ok, type Result } from "../../domain/result.js";
import {
  MarshalDefectError,
  MarshalReader,
  type MarshalBytes,
  type MarshalInt,
  type MarshalList,
  type MarshalString,
  type MarshalTuple,
  type MarshalDefect,
  type MarshalLimitExceeded,
} from "../../domain/python/marshalReader.js";
import {
  pyInstallerFailure,
  type PyInstallerFailure,
} from "./PyInstallerFailure.js";

const MAX_DEPTH = 16;
const MAX_NODES = 100_000;
const MAX_SEQUENCE = 100_000;
const MAX_STRING_BYTES = 65_536;
const MAX_LONG_DIGITS = 8;

export type MarshalValue =
  | number
  | string
  | Uint8Array
  | readonly MarshalValue[];

type SubsetValue =
  | MarshalInt
  | MarshalBytes
  | MarshalString
  | MarshalTuple<SubsetValue>
  | MarshalList<SubsetValue>;

const FORMAT_MESSAGES: Readonly<Record<MarshalDefect, string>> = {
  truncated: "PYZ marshal value is truncated",
  "negative-string-length": "PYZ marshal string has a negative length",
  "negative-sequence-length": "PYZ marshal sequence has a negative count",
  "negative-field": "PYZ marshal value has a negative count",
  "invalid-utf8": "PYZ marshal string is not valid UTF-8",
  "long-digit-range": "PYZ marshal long digit is out of range",
  "long-not-normalized": "PYZ marshal long is not normalized",
  "unresolved-reference":
    "PYZ marshal reference does not point at a completed value",
  "unsupported-type":
    "PYZ marshal value uses a type outside the supported subset",
};

const LIMIT_MESSAGES: Readonly<Record<MarshalLimitExceeded["limit"], string>> =
  {
    objects: "PYZ marshal value exceeds the depth or object bound",
    depth: "PYZ marshal value exceeds the depth or object bound",
    sequence: "PYZ marshal sequence exceeds the supported count",
    "string-bytes": "PYZ marshal string exceeds the supported length",
    "long-bytes": "PYZ marshal integer exceeds the safe range",
    "long-digits": "PYZ marshal integer exceeds the safe range",
  };

class PyzMarshalLimit {
  constructor(readonly message: string) {}
}

class PyzMarshalReader extends MarshalReader<SubsetValue> {
  constructor(bytes: Buffer) {
    super(bytes, {
      format: "pyinstaller-pyz-toc",
      limits: {
        maxObjects: MAX_NODES,
        maxDepth: MAX_DEPTH,
        maxStringBytes: MAX_STRING_BYTES,
        maxSequence: MAX_SEQUENCE,
        maxLongDigits: MAX_LONG_DIGITS,
      },
      publishContainers: "after-items",
    });
  }

  protected override wrap(value: SubsetValue): SubsetValue {
    return value;
  }

  protected override limitExceeded(exceeded: MarshalLimitExceeded): never {
    throw new PyzMarshalLimit(LIMIT_MESSAGES[exceeded.limit]);
  }

  override readTyped(
    type: number,
    depth: number,
    slot: number | undefined,
  ): SubsetValue {
    const value = super.readTyped(type, depth, slot);
    if (
      value.kind === "int" &&
      (value.value > MAX_SAFE || value.value < -MAX_SAFE)
    )
      throw new PyzMarshalLimit(LIMIT_MESSAGES["long-digits"]);
    return value;
  }
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export const readMarshalSubset = (
  bytes: Buffer,
): Result<MarshalValue, PyInstallerFailure> => {
  const reader = new PyzMarshalReader(bytes);
  let value: MarshalValue;
  try {
    value = project(reader.readObject(0), new WeakMap());
  } catch (cause: unknown) {
    if (cause instanceof PyzMarshalLimit)
      return err(pyInstallerFailure("limit", cause.message));
    if (cause instanceof MarshalDefectError)
      return err(
        pyInstallerFailure("malformed", FORMAT_MESSAGES[cause.defect]),
      );
    throw cause;
  }
  if (reader.offset !== bytes.length)
    return err(
      pyInstallerFailure(
        "malformed",
        "PYZ marshal value did not consume its table of contents",
      ),
    );
  return ok(value);
};

const project = (
  value: SubsetValue,
  projected: WeakMap<SubsetValue, MarshalValue>,
): MarshalValue => {
  switch (value.kind) {
    case "int":
      return Number(value.value);
    case "str":
    case "bytes":
      return value.value;
    case "tuple":
    case "list": {
      const known = projected.get(value);
      if (known !== undefined) return known;
      const items = value.items.map((item) => project(item, projected));
      projected.set(value, items);
      return items;
    }
  }
};
