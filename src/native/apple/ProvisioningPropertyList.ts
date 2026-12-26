import { hasBinaryPlistSignature } from "../../domain/apple/appleArchiveFormat.js";
import { decodeBinaryPropertyList } from "../../domain/apple/binaryPlistMaterializer.js";
import { plistDuplicateKeyLimitations } from "../../domain/apple/plistDuplicateKeys.js";
import { createPlistNumberProjection } from "../../domain/apple/plistNumbers.js";
import {
  MAX_PLIST_DEPTH,
  projectedScalarLimitations,
  projectPlistValue,
} from "../../domain/apple/plistValue.js";
import { estimateBinaryPlistExpansion } from "../../domain/apple/propertyListDecodeBudget.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { malformedInput } from "../../domain/parseFailure.js";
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

export const projectPropertyList = (source: unknown): DecodedPropertyList => {
  const projected = projectPlistValue(source);
  if (!isRecord(source) || !isRecord(projected.value))
    throw malformedInput("plist", "Property list is not a dictionary");
  return {
    source,
    values: projected.value as Record<string, JsonValue>,
    limitations: projectedScalarLimitations(projected),
    repeatedKeys: null,
  };
};

export const decodeProvisioningPropertyList = (
  bytes: Buffer,
): DecodedPropertyList => {
  const decoded = hasBinaryPlistSignature(bytes)
    ? decodeBinaryPropertyList(
        bytes,
        estimateBinaryPlistExpansion(bytes, DECODE_BYTES),
      )
    : parseXmlPropertyList(
        decodeXmlPlistText(bytes),
        MAX_PLIST_DEPTH,
        DECODE_BYTES,
      );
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
