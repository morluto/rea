import type { ApplePropertyListRead } from "../../domain/apple/appleDeclarations.js";
import { hasBinaryPlistSignature } from "../../domain/apple/appleArchiveFormat.js";
import { decodeBinaryPropertyList } from "../../domain/apple/binaryPlistMaterializer.js";
import { plistDuplicateKeyLimitations } from "../../domain/apple/plistDuplicateKeys.js";
import { createPlistNumberProjection } from "../../domain/apple/plistNumbers.js";
import {
  MAX_PLIST_DEPTH,
  projectedScalarLimitations,
  projectPlistValue,
} from "../../domain/apple/plistValue.js";
import { isPlistDictionary } from "../../domain/apple/plistUid.js";
import { estimateBinaryPlistExpansion } from "../../domain/apple/propertyListDecodeBudget.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import {
  malformedInput,
  ParseFailureError,
} from "../../domain/parseFailure.js";
import { parseXmlPropertyList } from "../../domain/propertyListKeys.js";
import { decodeXmlPlistText } from "../../domain/propertyListXmlText.js";
import { isRecord } from "../../kernel/isRecord.js";

const DECODE_BYTES = 64 * 1024 * 1024;

export interface DecodedPropertyList {
  readonly source: Readonly<Record<string, unknown>>;
  readonly values: Readonly<Record<string, JsonValue>>;
  readonly limitations: readonly string[];
  readonly repeatedKeys: string | null;
}

const notADictionary = () =>
  malformedInput("plist", "Property list is not a dictionary");

export const projectPropertyList = (source: unknown): DecodedPropertyList => {
  const projected = projectPlistValue(source);
  if (!isRecord(source) || !isRecord(projected.value)) throw notADictionary();
  return {
    source,
    values: projected.value as Record<string, JsonValue>,
    limitations: projectedScalarLimitations(projected),
    repeatedKeys: null,
  };
};

export const decodeApplePropertyList = (bytes: Buffer): DecodedPropertyList => {
  const decoded = hasBinaryPlistSignature(bytes)
    ? decodeBinaryPropertyList(
        bytes,
        estimateBinaryPlistExpansion(bytes, DECODE_BYTES, {
          uidProjection: true,
        }),
      )
    : parseXmlPropertyList(
        decodeXmlPlistText(bytes),
        MAX_PLIST_DEPTH,
        DECODE_BYTES,
      );
  if (!isPlistDictionary(decoded.value)) throw notADictionary();
  const projected = projectPropertyList(decoded.value);
  const repeated = plistDuplicateKeyLimitations(decoded.duplicateKeys);
  const numbers = createPlistNumberProjection(decoded.numberLiterals);
  return {
    source: projected.source,
    values: numbers.project(projected.values as JsonValue) as Record<
      string,
      JsonValue
    >,
    limitations: [
      ...projected.limitations,
      ...numbers.limitations(),
      ...repeated,
    ],
    repeatedKeys: repeated[0] ?? null,
  };
};

export const readApplePropertyList = (bytes: Buffer): ApplePropertyListRead => {
  try {
    const { values, repeatedKeys } = decodeApplePropertyList(bytes);
    return repeatedKeys === null
      ? { kind: "read", values }
      : { kind: "unknown", reason: repeatedKeys };
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return {
      kind:
        cause.kind === "limit" || cause.kind === "unsupported"
          ? "unknown"
          : "malformed",
      reason: cause.message,
    };
  }
};
