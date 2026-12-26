import { decodeXmlPropertyList } from "./propertyListXml.js";
import { preflightXmlPropertyListDecode } from "./apple/propertyListDecodeBudget.js";
import {
  decodeOpenStepPropertyList,
  startsOpenStepPropertyList,
} from "./propertyListOpenStep.js";
import {
  createPlistNumberCollector,
  type PlistNumberLiterals,
} from "./apple/plistNumbers.js";
import { MAX_PLIST_DEPTH } from "./apple/plistValue.js";
import {
  createPlistDuplicateKeyCollector,
  type PlistDuplicateKeys,
} from "./apple/plistDuplicateKeys.js";

export interface ParsedPropertyList {
  readonly value: unknown;
  readonly numberLiterals: PlistNumberLiterals;
  readonly duplicateKeys: PlistDuplicateKeys;
}

export const parseXmlPropertyList = (
  text: string,
  maximumDepth = MAX_PLIST_DEPTH,
  maximumXmlDecodeBytes?: number,
): ParsedPropertyList => {
  if (!startsOpenStepPropertyList(text)) {
    if (maximumXmlDecodeBytes !== undefined)
      preflightXmlPropertyListDecode(text, maximumXmlDecodeBytes);
    return decodeXmlPropertyList(text, maximumDepth);
  }
  const duplicates = createPlistDuplicateKeyCollector();
  return {
    value: decodeOpenStepPropertyList(text, maximumDepth, duplicates),
    numberLiterals: createPlistNumberCollector().result(true),
    duplicateKeys: duplicates.result(),
  };
};
