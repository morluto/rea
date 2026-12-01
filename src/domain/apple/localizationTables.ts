import { hasBinaryPlistSignature } from "./appleArchiveFormat.js";
import { decodeBinaryPropertyList } from "./binaryPlistMaterializer.js";
import { createPlistNumberProjection } from "./plistNumbers.js";
import {
  MAX_PLIST_DEPTH,
  binaryDatePrecisionOverlapLimitation,
  projectPlistValue,
  projectedScalarLimitations,
} from "./plistValue.js";
import { preflightPropertyListDecode } from "./propertyListDecodeBudget.js";
import { parseJsonWithDuplicatePolicy } from "../jsonDuplicateMember.js";
import { malformedInput, unsupportedInput } from "../parseFailure.js";
import {
  parseXmlPropertyList,
  type ParsedPropertyList,
} from "../propertyListKeys.js";
import { decodeOpenStepStrings } from "../propertyListOpenStep.js";
import { decodeXmlPlistText } from "../propertyListXmlText.js";
import { decodeStrictUtf8 } from "../strictUtf8.js";
import type { JsonValue } from "../jsonValue.js";
import { byteOrderMarkEncoding } from "../textByteOrderMark.js";

type LocalizationExtension = ".strings" | ".stringsdict" | ".xcstrings";
type LocalizationEncoding = "utf-8" | "utf-16le" | "utf-16be";
type LocalizationFormat =
  | "openstep-strings"
  | "xml-plist"
  | "binary-plist"
  | "string-catalog-json";

type StringUnit = {
  readonly value: string | null;
  readonly state?: string;
  readonly variations?: LocalizationVariation[];
  readonly format_key?: string;
  readonly variables?: FormatVariable[];
  readonly substitutions?: CatalogSubstitution[];
};

type LocalizationVariation = {
  readonly kind: string;
  readonly cases: Readonly<Record<string, StringUnit>>;
  readonly missing_other?: true;
};

type FormatVariable = {
  readonly name: string;
  readonly spec_type: string;
  readonly value_type?: string;
  readonly variation: LocalizationVariation;
};

type CatalogSubstitution = {
  readonly name: string;
  readonly arg_num: number;
  readonly format_specifier: string;
  readonly variations: LocalizationVariation[];
};

export interface LocalizationTableEntry extends StringUnit {
  readonly key: string;
  readonly localization?: string;
  readonly comment?: string;
}

interface LocalizationTable {
  readonly format: LocalizationFormat;
  readonly encoding?: LocalizationEncoding;
  readonly source_language?: string;
  readonly version?: string;
  readonly entries: Iterable<LocalizationTableEntry>;
}

const FORMAT = "apple-localization";
const LOCALIZED_FORMAT_KEY = "NSStringLocalizedFormatKey";
const RULE_TYPE_KEY = "NSStringFormatSpecTypeKey";
const VALUE_TYPE_KEY = "NSStringFormatValueTypeKey";
const PLIST_RULE_KINDS: ReadonlyMap<string, string> = new Map([
  ["NSStringPluralRuleType", "plural"],
  ["NSStringDeviceSpecificRuleType", "device"],
  ["NSStringVariableWidthRuleType", "width"],
]);

const record = (value: unknown, name: string): Record<string, unknown> => {
  if (
    value === null ||
    typeof value !== "object" ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    throw malformedInput(FORMAT, name + " must be a dictionary");
  return value as Record<string, unknown>;
};

const string = (value: unknown, name: string): string => {
  if (typeof value !== "string")
    throw malformedInput(FORMAT, name + " must be a string");
  return value;
};

const optionalString = (value: unknown, name: string): string | undefined =>
  value === undefined ? undefined : string(value, name);

const variation = (
  kind: string,
  cases: [string, StringUnit][],
): LocalizationVariation => {
  const values = Object.fromEntries(cases);
  return {
    kind,
    cases: values,
    ...(kind === "plural" && !Object.hasOwn(values, "other")
      ? { missing_other: true }
      : {}),
  };
};

const uniquePlistDictionary = (
  plist: ParsedPropertyList,
): Record<string, unknown> => {
  if (plist.duplicateKeys.replaced > 0)
    throw malformedInput(
      FORMAT,
      "duplicate plist key (" +
        plist.duplicateKeys.names.map((key) => JSON.stringify(key)).join(", ") +
        ")",
    );
  return record(plist.value, "Property list root");
};

const decodeBinaryPlist = (bytes: Buffer, budget: number): ParsedPropertyList =>
  decodeBinaryPropertyList(bytes, preflightPropertyListDecode(bytes, budget));

/** Preserve declared plist values and disclose unresolved source scalars. */
export const decodeLocalizationInfoPlist = (bytes: Buffer, budget: number) => {
  const preflight = hasBinaryPlistSignature(bytes)
    ? preflightPropertyListDecode(bytes, budget, undefined, {
        numberProjection: true,
        uidProjection: true,
      })
    : undefined;
  const plist =
    preflight === undefined
      ? parseXmlPropertyList(
          decodeXmlPlistText(bytes),
          MAX_PLIST_DEPTH,
          budget,
          {
            numberProjection: true,
          },
        )
      : decodeBinaryPropertyList(bytes, preflight);
  const dictionary = uniquePlistDictionary(plist);
  const numbers = createPlistNumberProjection(plist.numberLiterals);
  const projected = projectPlistValue(dictionary);
  const values = Object.fromEntries(
    Object.entries(projected.value as Record<string, JsonValue>).map(
      ([key, value]) => [key, numbers.project(value)],
    ),
  );
  const overlap = preflight?.datePrecisionOverlapCount ?? 0;
  const limitations = [
    ...projectedScalarLimitations(projected),
    ...numbers.limitations(),
  ];
  if (overlap > 0)
    limitations.push(binaryDatePrecisionOverlapLimitation(overlap));
  return { values, limitations };
};

const plistTableEntries = function* (
  plist: ParsedPropertyList,
  extension: ".strings" | ".stringsdict",
): IterableIterator<LocalizationTableEntry> {
  for (const [key, value] of Object.entries(uniquePlistDictionary(plist))) {
    if (extension === ".strings") {
      yield { key, value: string(value, ".strings value") };
      continue;
    }
    yield { key, ...plistRuleUnit(value) };
  }
};

const plistRuleCases = (kind: string, cases: Record<string, unknown>) =>
  variation(
    kind,
    Object.entries(cases).map(([label, value]) => [
      label,
      typeof value === "string" ? { value } : plistRuleUnit(value),
    ]),
  );

const plistRuleUnit = (value: unknown): StringUnit => {
  const { [LOCALIZED_FORMAT_KEY]: format, ...rules } = record(
    value,
    ".stringsdict entry",
  );
  const format_key = optionalString(format, LOCALIZED_FORMAT_KEY);
  const variables: FormatVariable[] = [];
  const variations: LocalizationVariation[] = [];
  for (const [name, value] of Object.entries(rules)) {
    const rule = record(value, ".stringsdict rule");
    const direct = PLIST_RULE_KINDS.get(name);
    if (direct === "width" || direct === "device") {
      variations.push(plistRuleCases(direct, rule));
      continue;
    }
    const {
      [RULE_TYPE_KEY]: rawType,
      [VALUE_TYPE_KEY]: rawValueType,
      ...cases
    } = rule;
    const spec_type = string(rawType, RULE_TYPE_KEY);
    const value_type = optionalString(rawValueType, VALUE_TYPE_KEY);
    variables.push({
      name,
      spec_type,
      ...(value_type === undefined ? {} : { value_type }),
      variation: plistRuleCases(
        PLIST_RULE_KINDS.get(spec_type) ?? spec_type,
        cases,
      ),
    });
  }
  if (format_key === undefined && variations.length === 0)
    throw malformedInput(
      FORMAT,
      ".stringsdict entry has no format string or device or width rule",
    );
  return {
    value: format_key ?? null,
    ...(format_key === undefined ? {} : { format_key }),
    ...(variables.length === 0 ? {} : { variables }),
    ...(variations.length === 0 ? {} : { variations }),
  };
};

const catalogVariations = (
  variations: unknown,
  depth: number,
): LocalizationVariation[] =>
  Object.entries(record(variations, "String Catalog variations")).map(
    ([kind, cases]) =>
      variation(
        kind,
        Object.entries(record(cases, "String Catalog variation cases")).map(
          ([label, item]) => [
            label,
            catalogUnit(
              record(item, "String Catalog variation case"),
              depth + 1,
            ),
          ],
        ),
      ),
  );

const catalogUnit = (
  unit: Record<string, unknown>,
  depth: number,
): StringUnit => {
  if (depth > MAX_PLIST_DEPTH)
    throw malformedInput(
      FORMAT,
      "String Catalog variations are nested too deeply",
    );
  const content =
    unit.stringUnit === undefined
      ? undefined
      : record(unit.stringUnit, "String Catalog stringUnit");
  const state = optionalString(content?.state, "String Catalog state");
  return {
    value:
      content === undefined
        ? null
        : string(content.value, "String Catalog value"),
    ...(state === undefined ? {} : { state }),
    ...(unit.variations === undefined
      ? {}
      : { variations: catalogVariations(unit.variations, depth) }),
    ...(unit.substitutions === undefined
      ? {}
      : { substitutions: catalogSubstitutions(unit.substitutions, depth) }),
  };
};

const catalogSubstitutions = (
  substitutions: unknown,
  depth: number,
): CatalogSubstitution[] =>
  Object.entries(record(substitutions, "String Catalog substitutions")).map(
    ([name, value]) => {
      const substitution = record(value, "String Catalog substitution");
      const { argNum, formatSpecifier, variations } = substitution;
      if (typeof argNum !== "number" || !Number.isSafeInteger(argNum))
        throw malformedInput(
          FORMAT,
          "String Catalog argNum must be an integer",
        );
      return {
        name,
        arg_num: argNum,
        format_specifier: string(
          formatSpecifier,
          "String Catalog formatSpecifier",
        ),
        variations: catalogVariations(variations, depth),
      };
    },
  );

const catalogEntries = function* (
  strings: Record<string, unknown>,
): IterableIterator<LocalizationTableEntry> {
  for (const [key, value] of Object.entries(strings)) {
    const item = record(value, "String Catalog entry");
    const comment = optionalString(item.comment, "String Catalog comment");
    const notes = comment === undefined ? {} : { comment };
    const localizations =
      item.localizations === undefined
        ? []
        : Object.entries(
            record(item.localizations, "String Catalog localizations"),
          );
    if (localizations.length === 0) yield { key, value: null, ...notes };
    for (const [localization, raw] of localizations) {
      const unit = record(raw, "String Catalog localization");
      yield {
        key,
        localization,
        ...catalogUnit(unit, 0),
        ...notes,
      };
    }
  }
};

const decodeCatalog = (bytes: Buffer): LocalizationTable => {
  if (byteOrderMarkEncoding(bytes) !== null)
    throw unsupportedInput(FORMAT, "String Catalog JSON must use UTF-8");
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "strip-signature");
  } catch (cause: unknown) {
    throw malformedInput(FORMAT, "String Catalog bytes are not valid UTF-8", {
      cause,
    });
  }
  const parsed = parseJsonWithDuplicatePolicy(text, "reject");
  if (!parsed.ok)
    throw malformedInput(
      FORMAT,
      parsed.duplicate === undefined
        ? "invalid String Catalog JSON"
        : "duplicate String Catalog key " +
            JSON.stringify(parsed.duplicate.name),
      { cause: parsed.cause },
    );
  const catalog = record(parsed.value, "String Catalog");
  return {
    format: "string-catalog-json",
    source_language: string(
      catalog.sourceLanguage,
      "String Catalog sourceLanguage",
    ),
    version: string(catalog.version, "String Catalog version"),
    entries: catalogEntries(record(catalog.strings, "String Catalog strings")),
  };
};

/** Select the source format once; consumers must exhaust entries before accepting a file. */
export const decodeLocalizationTable = (
  bytes: Buffer,
  extension: LocalizationExtension,
  plistDecodeBytes: number,
): LocalizationTable => {
  if (extension === ".xcstrings") return decodeCatalog(bytes);
  if (hasBinaryPlistSignature(bytes))
    return {
      format: "binary-plist",
      entries: plistTableEntries(
        decodeBinaryPlist(bytes, plistDecodeBytes),
        extension,
      ),
    };
  const text = decodeXmlPlistText(bytes);
  if (text.trimStart().startsWith("<"))
    return {
      format: "xml-plist",
      entries: plistTableEntries(
        parseXmlPropertyList(text, MAX_PLIST_DEPTH, plistDecodeBytes),
        extension,
      ),
    };
  if (extension !== ".strings")
    throw unsupportedInput(
      FORMAT,
      ".stringsdict requires an XML or binary plist",
    );
  const mark = byteOrderMarkEncoding(bytes);
  const encoding = mark === "utf-16le" || mark === "utf-16be" ? mark : "utf-8";
  return {
    format: "openstep-strings",
    encoding,
    entries: decodeOpenStepStrings(text),
  };
};

export const localizationVariationUnits = function* (
  entry: LocalizationTableEntry,
): IterableIterator<{
  readonly missingOther: boolean;
  readonly values: readonly StringUnit[];
}> {
  const variationsOf = (unit: StringUnit): LocalizationVariation[] => [
    ...(unit.variations ?? []),
    ...(unit.variables ?? []).map(({ variation }) => variation),
    ...(unit.substitutions ?? []).flatMap(({ variations }) => variations),
  ];
  const pending = variationsOf(entry);
  while (pending.length > 0) {
    const item = pending.pop()!;
    const values = Object.values(item.cases);
    yield {
      missingOther: item.missing_other === true,
      values,
    };
    for (const unit of values) pending.push(...variationsOf(unit));
  }
};
