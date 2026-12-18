import { invariantViolation } from "../internalInvariant.js";
import {
  readBinaryPlistLayout,
  writeBinaryPlistUnsigned,
} from "./binaryPlistLayout.js";
import { parseBinary } from "plist";
import { markPlistDictionary } from "./plistUid.js";
import {
  createPlistDuplicateKeyCollector,
  type PlistDuplicateKeys,
} from "./plistDuplicateKeys.js";
import { isStrictUtf8 } from "../strictUtf8.js";
import { byteOrderMarkEncoding } from "../textByteOrderMark.js";
import type { ParsedPropertyList } from "../propertyListKeys.js";
import {
  binaryPlistObjectEnd,
  decodeBinaryPlistScalars,
  scanBinaryPlistScalars,
  type BinaryPlistScalarMetadata,
} from "./plistScalars.js";
import {
  preflightPropertyListDecode,
  type BinaryPlistContainer,
  type PlistDecodePreflight,
} from "./propertyListDecodeBudget.js";

const scalarArrayInput = (
  bytes: Buffer,
  objects: readonly number[],
): Buffer => {
  const compatibleLayoutResult = readBinaryPlistLayout(bytes);
  if (!compatibleLayoutResult.ok)
    throw invariantViolation("binary plist decoder copy lost its trailer");
  const compatibleLayout = compatibleLayoutResult.value;
  const referenceWidth = compatibleLayout.referenceWidth;
  const objectCount = objects.length;
  const rootOffset = bytes.length;
  const rootLength = 10 + objects.length * referenceWidth;
  const tableOffset = rootOffset + rootLength;
  const output = Buffer.alloc(tableOffset + (objectCount + 1) * 8 + 32);
  bytes.copy(output);
  if (output[7] === 0x31) output[7] = 0x30;
  output[rootOffset] = 0xaf;
  output[rootOffset + 1] = 0x13;
  output.writeBigUInt64BE(BigInt(objects.length), rootOffset + 2);
  for (const [index, object] of objects.entries()) {
    output.writeBigUInt64BE(
      compatibleLayout.objectOffset(object),
      tableOffset + index * 8,
    );
    const offset = rootOffset + 10 + index * referenceWidth;
    writeBinaryPlistUnsigned(output, offset, referenceWidth, BigInt(index));
  }
  output.writeBigUInt64BE(BigInt(rootOffset), tableOffset + objectCount * 8);
  const nextTrailer = output.length - 32;
  output[nextTrailer + 6] = 8;
  output[nextTrailer + 7] = referenceWidth;
  output.writeBigUInt64BE(BigInt(objectCount + 1), nextTrailer + 8);
  output.writeBigUInt64BE(BigInt(objectCount), nextTrailer + 16);
  output.writeBigUInt64BE(BigInt(tableOffset), nextTrailer + 24);
  return output;
};

const scalarOccurrence = (
  value: unknown,
  uid: boolean,
  identity: boolean,
): unknown => {
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof Uint8Array)
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (uid && value !== null && typeof value === "object") {
    const copy = { ...value };
    if (identity) markPlistDictionary(copy, (value as { UID: number }).UID);
    return copy;
  }
  return value;
};

export const binaryPlistDuplicateKeys = (
  plan: PlistDecodePreflight,
): PlistDuplicateKeys => {
  const duplicates = createPlistDuplicateKeyCollector();
  for (const container of plan.binaryValuePlan?.containers ?? [])
    if (container.kind === "dictionary" && container.keys !== undefined)
      duplicates.dictionary(container.keys);
  return duplicates.result();
};

export const decodeBinaryPropertyList = (
  bytes: Buffer,
  plan: PlistDecodePreflight,
  metadata: BinaryPlistScalarMetadata = scanBinaryPlistScalars(bytes, plan),
  options: { readonly exactIntegers?: boolean } = {},
): ParsedPropertyList => ({
  value: decodeBinaryPlistValue(bytes, plan, metadata, options),
  numberLiterals: metadata.literals,
  duplicateKeys: binaryPlistDuplicateKeys(plan),
});

export const decodeBinaryPlistValue = (
  bytes: Buffer,
  plan: PlistDecodePreflight,
  metadata: BinaryPlistScalarMetadata = scanBinaryPlistScalars(bytes, plan),
  { exactIntegers = false }: { readonly exactIntegers?: boolean } = {},
): unknown => {
  const source = plan.binaryValuePlan;
  if (source === undefined)
    throw invariantViolation("Binary plist source plan is missing");
  const compatible = decodeBinaryPlistScalars(bytes, metadata, plan);
  const scalars = parseBinary(
    scalarArrayInput(
      compatible,
      source.scalars.map(({ object }) => object),
    ),
  ) as unknown[];
  if (exactIntegers && metadata.exactIntegers.length > 0) {
    const layout = readBinaryPlistLayout(bytes);
    if (!layout.ok)
      throw invariantViolation(
        "binary plist trailer was not validated by its preflight",
      );
    const exact = new Map(
      metadata.exactIntegers.map(({ offset, value }) => [offset, value]),
    );
    source.scalars.forEach(({ object }, index) => {
      const value = exact.get(Number(layout.value.objectOffset(object)));
      if (value !== undefined) scalars[index] = value;
    });
  }
  const scalarIndex = new Map(
    source.scalars.map((scalar, index) => [scalar.object, index]),
  );
  const containers = new Map(
    source.containers.map((container) => [container.object, container]),
  );
  const pending: {
    container: BinaryPlistContainer;
    value: unknown[] | Record<string, unknown>;
    next: number;
  }[] = [];
  const materialize = (object: number): unknown => {
    const container = containers.get(object);
    if (container === undefined) {
      const index = scalarIndex.get(object);
      if (index === undefined)
        throw invariantViolation("Binary plist scalar source is missing");
      return scalarOccurrence(
        scalars[index],
        source.scalars[index]!.uid,
        source.uidIdentity,
      );
    }
    const value = container.kind === "array" ? [] : {};
    if (container.kind === "dictionary" && source.uidIdentity)
      markPlistDictionary(value);
    if (container.references.length > 0)
      pending.push({ container, value, next: 0 });
    return value;
  };
  const root = materialize(source.topObject);
  const property: PropertyDescriptor = {
    enumerable: true,
    configurable: true,
    writable: true,
  };
  while (pending.length > 0) {
    const frame = pending[pending.length - 1]!;
    const index = frame.next++;
    const { container } = frame;
    if (frame.next === container.references.length) pending.pop();
    const child = materialize(container.references[index]!);
    if (Array.isArray(frame.value)) frame.value.push(child);
    else {
      property.value = child;
      Object.defineProperty(
        frame.value,
        container.keys?.[index] ?? index,
        property,
      );
    }
  }
  return root;
};

const storedPlistPayload = (
  bytes: Buffer,
  offset: number,
  objectEnd: number,
  referenceWidth: number,
):
  | { readonly type: number; readonly payload: Buffer }
  | "unreadable"
  | null => {
  if (offset < 8 || offset >= objectEnd) return "unreadable";
  const marker = bytes[offset];
  if (marker === undefined) return "unreadable";
  const type = marker >> 4;
  if (type !== 4 && type !== 5 && type !== 6 && type !== 7) return null;
  const end = binaryPlistObjectEnd(bytes, offset, objectEnd, referenceWidth);
  if (end === undefined) return "unreadable";
  const start =
    (marker & 0x0f) === 0x0f
      ? offset + 2 + (1 << (bytes[offset + 1]! & 0x0f))
      : offset + 1;
  return { type, payload: bytes.subarray(start, end) };
};

const wideTextDecoder = (
  encoding: "utf-16le" | "utf-16be",
  ignoreBOM: boolean,
) => {
  const fatal = new TextDecoder(encoding, { fatal: true, ignoreBOM });
  const lossy = new TextDecoder(encoding, { ignoreBOM });
  return (payload: Buffer): BinaryPlistText => {
    try {
      return { text: fatal.decode(payload), complete: true };
    } catch (cause: unknown) {
      if (!(cause instanceof TypeError)) throw cause;
      return { text: lossy.decode(payload), complete: false };
    }
  };
};

const DATA_TEXT_DECODERS = {
  "utf-16le": wideTextDecoder("utf-16le", false),
  "utf-16be": wideTextDecoder("utf-16be", false),
};
const decodeWideString = wideTextDecoder("utf-16be", true);

const storedDataText = (payload: Buffer): BinaryPlistText | null => {
  const encoding = byteOrderMarkEncoding(payload);
  if (encoding === "utf-32") return null;
  if (encoding !== null) return DATA_TEXT_DECODERS[encoding](payload);
  const text = payload.toString("utf8");
  return {
    text,
    complete: !text.startsWith("\ufeff") || isStrictUtf8(payload),
  };
};

const storedPlistText = (
  type: number,
  payload: Buffer,
): BinaryPlistText | null => {
  switch (type) {
    case 4:
      return storedDataText(payload);
    case 5:
      return { text: payload.toString("latin1"), complete: true };
    case 6:
      return decodeWideString(payload);
    default:
      return {
        text: payload.toString("utf8"),
        complete: isStrictUtf8(payload),
      };
  }
};

export interface BinaryPlistText {
  readonly text: string;
  readonly complete: boolean;
}

export const decodeBinaryPlistText = (
  bytes: Buffer,
  maxBytes: number,
): BinaryPlistText => {
  decodeBinaryPlistValue(bytes, preflightPropertyListDecode(bytes, maxBytes));
  const layout = readBinaryPlistLayout(bytes);
  if (!layout.ok)
    throw invariantViolation(
      "binary plist trailer was not validated by its preflight",
    );
  const texts: string[] = [];
  let decoded = 0;
  let complete = true;
  const objectEnd = Number(layout.value.offsetTable);
  for (const offset of new Set(layout.value.objectOffsets())) {
    const stored = storedPlistPayload(
      bytes,
      Number(offset),
      objectEnd,
      layout.value.referenceWidth,
    );
    if (stored === null) continue;
    if (stored === "unreadable" || decoded + stored.payload.length > maxBytes) {
      complete = false;
      continue;
    }
    decoded += stored.payload.length;
    const text = storedPlistText(stored.type, stored.payload);
    if (text?.complete !== true) complete = false;
    if (text !== null) texts.push(text.text);
  }
  return { text: texts.join("\n"), complete };
};
