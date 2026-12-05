/** Tag tables of the Nuitka 4.3.5 constants blob value format.
 *
 * Provenance, read at upstream tag 4.3.5: the tag table of
 * `constants_blob_spec.h`, the reader `HelpersConstantsBlob.c`
 * (`_unpackBlobConstant`) and the writer `DataComposer._writeConstantValue`.
 * The tables group the tags by the shape of their operand; how a group is
 * read is decided by `NuitkaConstantValueReader`.
 */

import { BinaryReader } from "../binaryContainer.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import type { NuitkaConstantValue } from "./nuitkaFacts.js";
import {
  NUITKA_CONST_CODE_FLAG,
  NUITKA_CONST_CODE_KIND,
  NUITKA_CONST_CODE_KIND_MASK,
  NUITKA_CONST_FLOAT_SPECIAL,
  NUITKA_CONST_TAG,
} from "./NuitkaWireFormat.js";

const TAG = NUITKA_CONST_TAG;

export type NuitkaContainerKind = Extract<
  NuitkaConstantValue,
  { value_kind: "container" }
>["container_kind"];

export type NuitkaFloatPart = Extract<
  NuitkaConstantValue,
  { value_kind: "complex" }
>["real"];

export type NuitkaCodeKind = Extract<
  NuitkaConstantValue,
  { value_kind: "code-object" }
>["code_kind"];

export type NuitkaBuiltinReference = Extract<
  NuitkaConstantValue,
  { value_kind: "builtin" }
>["reference"];

/** A value stored as a run of bytes. */
export type NuitkaPayloadKind = "text" | "bytes" | "bytearray" | "blob-data";

/**
 * The writer picks a text form by the encoded length and content: empty,
 * one byte, a NUL inside forces the length prefix, and an identifier is
 * stored as an attribute name. Every form decodes to the same UTF-8 text.
 */
export type NuitkaTextForm =
  | "empty"
  | "single"
  | "length-prefixed"
  | "zero-terminated";

export type NuitkaBytesForm = "single" | "length-prefixed" | "zero-terminated";

/** The sign a tag carries; the magnitude follows as its operand. */
export type NuitkaIntegerSign = 1n | -1n;

export interface NuitkaContainerShape {
  readonly kind: NuitkaContainerKind;
  /** The element count is read from the blob; a fixed count is not. */
  readonly counted: boolean;
  /** A dictionary stores all its keys, then all its values. */
  readonly keysThenValues?: true;
  readonly fixedCount?: number;
}

export interface NuitkaIndexedBuiltin {
  readonly reference: "anonymous" | "special";
  /** The Python object each one-byte index stands for. */
  readonly names: ReadonlyMap<number, string>;
}

/** `none`, `true` and `false` carry no operand. */
export const NUITKA_SINGLETON_VALUES: ReadonlyMap<number, NuitkaConstantValue> =
  new Map([
    [TAG.none, { value_kind: "none" }],
    [TAG.true, { value_kind: "bool", bool_value: true }],
    [TAG.false, { value_kind: "bool", bool_value: false }],
  ]);

export const NUITKA_TEXT_FORMS: ReadonlyMap<number, NuitkaTextForm> = new Map([
  [TAG.textEmpty, "empty"],
  [TAG.textSingle, "single"],
  [TAG.textUtf8LengthPrefixed, "length-prefixed"],
  [TAG.textUtf8ZeroTerminated, "zero-terminated"],
  [TAG.attributeName, "zero-terminated"],
]);

export const NUITKA_BYTES_FORMS: ReadonlyMap<number, NuitkaBytesForm> = new Map(
  [
    [TAG.bytesSingle, "single"],
    [TAG.bytesLengthPrefixed, "length-prefixed"],
    [TAG.bytesZeroTerminated, "zero-terminated"],
  ],
);

/** Small integers store their magnitude as one ULEB128 value. The two `int`
 * tags exist for Python 2 builds only and read the same way; a Python 3
 * reader has no case for them. */
export const NUITKA_SMALL_INTEGER_SIGNS: ReadonlyMap<
  number,
  NuitkaIntegerSign
> = new Map([
  [TAG.longPositiveSmall, 1n],
  [TAG.longNegativeSmall, -1n],
  [TAG.intPositive, 1n],
  [TAG.intNegative, -1n],
]);

/** Large integers store a limb count and then that many 31-bit limbs, most
 * significant limb first. */
export const NUITKA_LARGE_INTEGER_SIGNS: ReadonlyMap<
  number,
  NuitkaIntegerSign
> = new Map([
  [TAG.longPositiveLarge, 1n],
  [TAG.longNegativeLarge, -1n],
]);

export const NUITKA_CONTAINER_SHAPES: ReadonlyMap<
  number,
  NuitkaContainerShape
> = new Map([
  [TAG.tuple, { kind: "tuple", counted: true }],
  [TAG.list, { kind: "list", counted: true }],
  [TAG.set, { kind: "set", counted: true }],
  [TAG.frozenset, { kind: "frozenset", counted: true }],
  [TAG.dict, { kind: "dict", counted: true, keysThenValues: true }],
  [TAG.frozendict, { kind: "frozendict", counted: true, keysThenValues: true }],
  [TAG.slice, { kind: "slice", counted: false, fixedCount: 3 }],
  [TAG.range, { kind: "range", counted: false, fixedCount: 3 }],
  [TAG.genericAlias, { kind: "generic-alias", counted: false, fixedCount: 2 }],
  [TAG.unionType, { kind: "union-type", counted: false, fixedCount: 1 }],
]);

/** A one-byte index into a table of Python objects the blob does not
 * store. Names are what the 4.3.5 C reader resolves for a Python 3
 * target: `_unpackAnonValue` and `_unpackSpecialValue` of
 * `HelpersConstantsBlob.c`. An index outside those tables keeps its
 * number and loses its name; the writer's own table also lists 8 and 9,
 * which the reader does not resolve. */
export const NUITKA_INDEXED_BUILTINS: ReadonlyMap<
  number,
  NuitkaIndexedBuiltin
> = new Map([
  [
    TAG.builtinAnon,
    {
      reference: "anonymous",
      names: new Map([
        [0, "type(None)"],
        [1, "type(Ellipsis)"],
        [2, "type(NotImplemented)"],
        [3, "function"],
        [4, "generator"],
        [5, "builtin_function_or_method"],
        [6, "code"],
        [7, "module"],
        [10, "types.UnionType"],
      ]),
    },
  ],
  [
    TAG.builtinSpecial,
    {
      reference: "special",
      names: new Map([
        [0, "builtins.Ellipsis"],
        [1, "builtins.NotImplemented"],
        [2, "sys.version_info"],
      ]),
    },
  ],
]);

/** Builtins the blob names with a NUL-terminated string. */
export const NUITKA_NAMED_BUILTINS: ReadonlyMap<
  number,
  NuitkaBuiltinReference
> = new Map([
  [TAG.builtinNamed, "named"],
  [TAG.builtinException, "exception"],
]);

/**
 * The special float tag stores an index, not bits. `float_bits_hex` is the
 * value the index names, encoded exactly as an ordinary float travels: its
 * eight bytes as the blob stores them, little-endian. A reader of the field
 * therefore treats both forms alike.
 */
export const NUITKA_SPECIAL_FLOATS: ReadonlyMap<number, NuitkaFloatPart> =
  new Map([
    [
      NUITKA_CONST_FLOAT_SPECIAL.positiveZero,
      {
        float_value: 0,
        float_bits_hex: "0000000000000000",
        float_special: "positive-zero",
      },
    ],
    [
      NUITKA_CONST_FLOAT_SPECIAL.negativeZero,
      {
        float_value: -0,
        float_bits_hex: "0000000000000080",
        float_special: "negative-zero",
      },
    ],
    [
      NUITKA_CONST_FLOAT_SPECIAL.positiveNan,
      {
        float_value: null,
        float_bits_hex: "000000000000f87f",
        float_special: "positive-nan",
      },
    ],
    [
      NUITKA_CONST_FLOAT_SPECIAL.negativeNan,
      {
        float_value: null,
        float_bits_hex: "000000000000f8ff",
        float_special: "negative-nan",
      },
    ],
    [
      NUITKA_CONST_FLOAT_SPECIAL.positiveInfinity,
      {
        float_value: null,
        float_bits_hex: "000000000000f07f",
        float_special: "positive-infinity",
      },
    ],
    [
      NUITKA_CONST_FLOAT_SPECIAL.negativeInfinity,
      {
        float_value: null,
        float_bits_hex: "000000000000f0ff",
        float_special: "negative-infinity",
      },
    ],
  ]);

export const NUITKA_CODE_KINDS: ReadonlyMap<number, NuitkaCodeKind> = new Map([
  [TAG.codeObject, "function"],
  [TAG.moduleCodeObject, "module"],
  [TAG.classCodeObject, "class"],
  [TAG.generatorExpressionCodeObject, "generator-expression"],
]);

/** Every flag bit by the name the spec gives it. The two kind bits select
 * one value together. */
const CODE_FLAG_NAMES: readonly (readonly [number, string])[] = [
  [NUITKA_CONST_CODE_FLAG.qualname, "qualname"],
  [NUITKA_CONST_CODE_FLAG.freeVars, "free-vars"],
  [NUITKA_CONST_CODE_FLAG.kwOnly, "kw-only"],
  [NUITKA_CONST_CODE_FLAG.posOnly, "pos-only"],
  [NUITKA_CONST_CODE_FLAG.optimized, "optimized"],
  [NUITKA_CONST_CODE_FLAG.newlocals, "newlocals"],
  [NUITKA_CONST_CODE_FLAG.varargs, "varargs"],
  [NUITKA_CONST_CODE_FLAG.varkeywords, "varkeywords"],
  [NUITKA_CONST_CODE_FLAG.futureDivision, "future-division"],
  [NUITKA_CONST_CODE_FLAG.futureUnicodeLiterals, "future-unicode-literals"],
  [NUITKA_CONST_CODE_FLAG.futurePrintFunction, "future-print-function"],
  [NUITKA_CONST_CODE_FLAG.futureAbsoluteImport, "future-absolute-import"],
  [NUITKA_CONST_CODE_FLAG.futureGeneratorStop, "future-generator-stop"],
  [NUITKA_CONST_CODE_FLAG.futureAnnotations, "future-annotations"],
  [NUITKA_CONST_CODE_FLAG.futureBarryAsBdfl, "future-barry-as-bdfl"],
  [NUITKA_CONST_CODE_FLAG.nofree, "nofree"],
];

const CODE_KIND_NAMES: ReadonlyMap<number, string> = new Map([
  [NUITKA_CONST_CODE_KIND.generator, "generator"],
  [NUITKA_CONST_CODE_KIND.coroutine, "coroutine"],
  [NUITKA_CONST_CODE_KIND.asyncgen, "asyncgen"],
]);

const KNOWN_CODE_FLAG_BITS = CODE_FLAG_NAMES.reduce(
  (mask, [bit]) => mask | bit,
  NUITKA_CONST_CODE_KIND_MASK,
);

/** The code object flag bits that are set, each by name; a bit outside the
 * 4.3.5 table is `flag-0x<hex>`. */
export const nuitkaCodeFlagNames = (flags: number): string[] => {
  const names = CODE_FLAG_NAMES.filter(([bit]) => (flags & bit) !== 0).map(
    ([, name]) => name,
  );
  const kind = CODE_KIND_NAMES.get(flags & NUITKA_CONST_CODE_KIND_MASK);
  if (kind !== undefined) names.push(kind);
  let unknown = flags & ~KNOWN_CODE_FLAG_BITS;
  for (let bit = 1; Number.isSafeInteger(bit) && unknown !== 0; bit *= 2)
    if ((unknown & bit) !== 0) names.push(`flag-0x${bit.toString(16)}`);
  return names;
};

/** A published value for a run of payload bytes. Text is null when the
 * UTF-8 bytes do not decode strictly; the exact bytes always follow. */
export const nuitkaPayloadValue = (
  kind: NuitkaPayloadKind,
  bytes: Buffer,
): NuitkaConstantValue => {
  const hex = bytes.toString("hex");
  switch (kind) {
    case "text":
      return {
        value_kind: "text",
        text: decodeUtf8PreservingBomOrNull(bytes),
        text_hex: hex,
        text_byte_length: bytes.length,
      };
    case "bytes":
      return {
        value_kind: "bytes",
        bytes_hex: hex,
        bytes_length: bytes.length,
      };
    case "bytearray":
      return {
        value_kind: "bytearray",
        bytes_hex: hex,
        bytes_length: bytes.length,
      };
    case "blob-data":
      return {
        value_kind: "blob-data",
        data_hex: hex,
        data_length: bytes.length,
      };
  }
};

/** The three float fields of one stored 8-byte double. */
export const nuitkaFloatPart = (bytes: Buffer): NuitkaFloatPart => {
  const value = new BinaryReader(bytes, true, "nuitka float").f64(0);
  return {
    float_value: Number.isFinite(value) ? value : null,
    float_bits_hex: bytes.toString("hex"),
    float_special: null,
  };
};

/** The length of a string as JSON writes it, an upper bound counted without
 * building it: two quotes, six characters for a control character or a
 * surrogate unit, two for a quote or a backslash, one for anything else. */
const jsonStringLength = (value: string): number => {
  let length = 2;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0x20 || (unit >= 0xd800 && unit <= 0xdfff)) length += 6;
    else if (unit === 0x22 || unit === 0x5c) length += 2;
    else length += 1;
  }
  return length;
};

/**
 * An upper bound, counted from its fields without building the JSON, of the
 * bytes one published constant takes in the Evidence: key names, punctuation
 * and numbers by kind, each string as JSON escapes it, each hex field at two
 * characters a byte. A value the blob repeats through its `previous` tag is
 * published again in full, so it costs this much again.
 */
export const nuitkaConstantRepresentationBytes = (
  value: NuitkaConstantValue,
): number => {
  switch (value.value_kind) {
    case "text":
      return (
        80 +
        value.text_hex.length +
        (value.text === null ? 4 : jsonStringLength(value.text))
      );
    case "bytes":
    case "bytearray":
      return 72 + value.bytes_hex.length;
    case "blob-data":
      return 72 + value.data_hex.length;
    case "int":
      return 40 + jsonStringLength(value.integer_decimal);
    case "float":
      return (
        120 + (value.float_special === null ? 0 : value.float_special.length)
      );
    case "complex":
      return 300;
    case "builtin":
      return 84 + (value.name === null ? 0 : jsonStringLength(value.name));
    case "code-object":
      return (
        290 +
        jsonStringLength(value.name) +
        (value.qualname === null ? 0 : jsonStringLength(value.qualname)) +
        value.flags.reduce(
          (total, flag) => total + jsonStringLength(flag) + 1,
          0,
        )
      );
    case "container":
      return 80 + value.container_kind.length;
    case "unknown":
      return 40;
    case "none":
    case "bool":
      return 40;
  }
};
