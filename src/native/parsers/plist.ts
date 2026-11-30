import { decodeBinaryPropertyList } from "../../domain/apple/binaryPlistMaterializer.js";
import { parseLastWinsJson } from "../../domain/jsonDuplicateMember.js";
import {
  plistDuplicateKeyLimitations,
  type PlistDuplicateKeys,
} from "../../domain/apple/plistDuplicateKeys.js";

import {
  AnalysisOutputError,
  type AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import {
  binaryDatePrecisionOverlapLimitation,
  negativeZeroReal,
  negativeZeroRealLimitation,
  nonFiniteRealLimitation,
  projectPlistValue,
  MAX_NATIVE_PLIST_NESTING_DEPTH,
  unknownDateLimitation,
  unknownScalarLimitation,
  type ProjectedPlistValue,
  PlistNestingLimitError,
} from "../../domain/apple/plistValue.js";
import { parseXmlPropertyList } from "../../domain/propertyListKeys.js";
import { startsOpenStepPropertyList } from "../../domain/propertyListOpenStep.js";
import { xmlElementDepthConstraint } from "../../domain/xmlDocument.js";
import {
  malformedInput,
  type ParseFailureError,
} from "../../domain/parseFailure.js";
import { InternalInvariantError } from "../../domain/internalInvariant.js";
import { err, ok, type Result } from "../../domain/result.js";

import {
  incompletePlistNumberLimitation,
  createPlistNumberProjection,
  resolvePlistNumberSource,
  type PlistNumberLiterals,
} from "../../domain/apple/plistNumbers.js";
import { UnsupportedBinaryPlistUidError } from "../../domain/apple/plistScalars.js";
import {
  estimateBinaryPlistExpansion,
  isPlistDecodeBudgetFailure,
  isPlistInternalDtdFailure,
  plistDecodeMinimumEstimatedBytes,
  preflightXmlPlistBytes,
  preflightXmlPropertyListDecode,
} from "../../domain/apple/propertyListDecodeBudget.js";
import {
  DEFAULT_NATIVE_PLIST_DECODE_BYTES,
  nativePlistBudgetLimit,
} from "../../domain/apple/nativePlistBudgets.js";
import { hasBinaryPlistSignature } from "../../domain/apple/appleArchiveFormat.js";
import { XmlPlistTextDecodeError } from "../../domain/propertyListXmlText.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import { errorMessage } from "../../kernel/errorMessage.js";

/** Stable bundle metadata projected from one plist value. */
export interface PlistBundleMetadata {
  readonly identifier: string | null;
  readonly executable: string | null;
  readonly name: string | null;
  readonly version: string | null;
  readonly short_version: string | null;
}

/** One decoded plist with bundle metadata and decoding limitations. */
export interface ParsedPlist {
  readonly value: unknown;
  readonly bundle: PlistBundleMetadata;
  readonly limitations: readonly string[];
}

/** Digits of a JSON number literal that has no fraction or exponent. */
const INTEGRAL_LITERAL = /^-?\d+$/u;

/** An unsafe integral JSON literal, kept separate from caller-authored objects. */
class PlistJsonIntegerLiteral {
  constructor(
    readonly value: number,
    readonly digits: string,
  ) {}
}

/** One JSON parse attempt, retaining its facts or failure for final projection. */
export interface PlistJsonParseAttempt {
  readonly rootKind: "container" | "scalar" | "invalid";
  readonly nonFiniteNumberObserved: boolean;
  /** Whether plutil should supply XML number types; false for malformed JSON. */
  readonly needsNumberTypes: boolean;
  project(
    xmlConversion?: string,
    maxDecodedBytes?: number,
  ): Result<ParsedPlist, PlistParseError>;
}

type PlistParseError = AnalysisOutputError | AnalysisResourceConstraintError;

const plistNestingError = (
  cause: PlistNestingLimitError,
): AnalysisResourceConstraintError =>
  parseLimitConstraint(
    "inspect_plist",
    "memory",
    cause,
    fixedAllowanceOptions("The native plist nesting allowance", "parser", {
      limit: MAX_NATIVE_PLIST_NESTING_DEPTH,
      unit: "levels",
    }),
  );

const NATIVE_XML_DTD_MESSAGE =
  "XML plist DOCTYPE internal subset is not allowed";

const plistInternalDtdError = (
  cause: ParseFailureError<"limit">,
): AnalysisResourceConstraintError =>
  parseLimitConstraint(
    "inspect_plist",
    "memory",
    cause,
    fixedAllowanceOptions("The native XML plist DTD allowance", "parser"),
  );

const plistDecodeBudgetError = (
  cause: ParseFailureError<"limit">,
  maxDecodedBytes: number,
): AnalysisResourceConstraintError => {
  const minimumEstimatedBytes = plistDecodeMinimumEstimatedBytes(cause);
  return parseLimitConstraint("inspect_plist", "memory", cause, {
    retryable: false,
    ...(minimumEstimatedBytes === undefined
      ? {}
      : {
          reportedLimitContext: {
            minimum_estimated_bytes: minimumEstimatedBytes,
          },
        }),
    limit: nativePlistBudgetLimit("max_decoded_bytes", maxDecodedBytes),
  });
};

/**
 * Project a decode failure. A broken internal assumption is a REA defect, not
 * a plist fault, so it is rethrown rather than reported as plist output.
 */
const plistOutputError = (cause: unknown, reason?: string): PlistParseError => {
  if (cause instanceof InternalInvariantError) throw cause;
  if (cause instanceof PlistNestingLimitError) return plistNestingError(cause);
  const xmlDepth = xmlElementDepthConstraint("inspect_plist", undefined, cause);
  if (xmlDepth !== undefined) return xmlDepth;
  return new AnalysisOutputError(
    "inspect_plist",
    reason ?? errorMessage(cause),
    {
      cause,
    },
  );
};

/**
 * Read plutil JSON once, retaining exact unsafe integral literals. Optional XML
 * classification and each independent output projection use these same facts.
 */
export const readPlistJson = (output: string): PlistJsonParseAttempt => {
  let decoded: Result<unknown, unknown>;
  let needsNumberTypes = false;
  let nonFiniteNumberObserved = false;
  try {
    // plutil output can carry a UTF-8 BOM, which JSON.parse rejects outright.
    const text = output.replace(/^\uFEFF/u, "");
    decoded = ok(
      parseLastWinsJson(
        text,
        (
          _key: string,
          item: unknown,
          context?: { readonly source?: string },
        ) => {
          const source = context?.source;
          if (typeof item === "number" && !Number.isFinite(item))
            nonFiniteNumberObserved = true;
          if (
            typeof item !== "number" ||
            Number.isSafeInteger(item) ||
            source === undefined ||
            !INTEGRAL_LITERAL.test(source)
          )
            return item;
          // JSON prints integral <real> and <integer> values alike.
          needsNumberTypes = true;
          return new PlistJsonIntegerLiteral(item, source);
        },
      ),
    );
  } catch (cause: unknown) {
    decoded = err(cause);
  }
  return {
    rootKind: !decoded.ok
      ? "invalid"
      : decoded.value !== null &&
          typeof decoded.value === "object" &&
          !(decoded.value instanceof PlistJsonIntegerLiteral)
        ? "container"
        : "scalar",
    needsNumberTypes: decoded.ok && needsNumberTypes,
    nonFiniteNumberObserved: decoded.ok && nonFiniteNumberObserved,
    project: (xmlConversion, maxDecodedBytes) =>
      projectPlistJsonAttempt(decoded, xmlConversion, maxDecodedBytes),
  };
};

/** Recognize JSON source using fatal UTF-8; other encodings retain conversion. */
export const readPlistJsonSource = (
  bytes: Buffer,
): PlistJsonParseAttempt | undefined => {
  try {
    return readPlistJson(decodeStrictUtf8(bytes, "strip-signature"));
  } catch {
    return undefined;
  }
};

const projectPlistJsonAttempt = (
  attempt: Result<unknown, unknown>,
  xmlConversion: string | undefined,
  maxDecodedBytes: number = DEFAULT_NATIVE_PLIST_DECODE_BYTES,
): Result<ParsedPlist, PlistParseError> => {
  let literals: PlistNumberLiterals | undefined;
  let exactIntegerCount = 0;
  let ambiguousNumberCount = 0;
  let negativeZeroRealCount = 0;
  const project = (item: unknown, depth: number): unknown => {
    if (depth > MAX_NATIVE_PLIST_NESTING_DEPTH)
      throw new PlistNestingLimitError(MAX_NATIVE_PLIST_NESTING_DEPTH);
    // A plist integer has no signed zero, so -0 can only come from a real.
    if (typeof item === "number" && Object.is(item, -0)) {
      negativeZeroRealCount += 1;
      return negativeZeroReal();
    }
    if (item instanceof PlistJsonIntegerLiteral) {
      const source = resolvePlistNumberSource(
        item.value,
        literals,
        item.digits,
      );
      if (source.kind === "integer") {
        exactIntegerCount += 1;
        return { $plist_type: "integer", decimal: source.decimal };
      }
      // An integral <real> decodes exactly; only its JSON spelling is integral.
      if (source.kind === "real") return item.value;
      ambiguousNumberCount += 1;
      return item.value;
    }
    if (Array.isArray(item))
      return item.map((child) => project(child, depth + 1));
    if (item !== null && typeof item === "object")
      return Object.fromEntries(
        Object.entries(item).map(([key, value]) => [
          key,
          project(value, depth + 1),
        ]),
      );
    return item;
  };
  let value: unknown;
  try {
    // Preserve XML-before-JSON failure precedence during final projection.
    if (xmlConversion !== undefined) {
      if (!startsOpenStepPropertyList(xmlConversion)) {
        preflightXmlPropertyListDecode(xmlConversion, maxDecodedBytes, {
          numberProjection: true,
          budget: "the native plist decode budget",
          dtdMessage: NATIVE_XML_DTD_MESSAGE,
        });
      }
      literals = parseXmlPropertyList(
        xmlConversion,
        MAX_NATIVE_PLIST_NESTING_DEPTH,
      ).numberLiterals;
    }
    if (!attempt.ok) return err(plistOutputError(attempt.error));
    value = project(attempt.value, 0);
  } catch (cause: unknown) {
    if (isPlistInternalDtdFailure(cause))
      return err(plistInternalDtdError(cause));
    if (isPlistDecodeBudgetFailure(cause))
      return err(plistDecodeBudgetError(cause, maxDecodedBytes));
    return err(plistOutputError(cause));
  }
  return ok({
    value,
    bundle: projectPlistBundle(value),
    limitations: [
      ...negativeZeroLimitations(negativeZeroRealCount),
      ...(literals?.incomplete === true
        ? [incompletePlistNumberLimitation]
        : []),
      ...numberLimitations(exactIntegerCount, ambiguousNumberCount),
    ],
  });
};

/**
 * Parse plutil XML output for a plist that JSON cannot express, such as one
 * containing data, dates, or non-finite reals.
 */
export const parsePlistXml = (
  output: string,
  maxDecodedBytes: number = DEFAULT_NATIVE_PLIST_DECODE_BYTES,
): Result<ParsedPlist, PlistParseError> => {
  if (!startsOpenStepPropertyList(output)) {
    try {
      preflightXmlPropertyListDecode(output, maxDecodedBytes, {
        numberProjection: true,
        budget: "the native plist decode budget",
        dtdMessage: NATIVE_XML_DTD_MESSAGE,
      });
    } catch (cause: unknown) {
      if (isPlistInternalDtdFailure(cause))
        return err(plistInternalDtdError(cause));
      if (isPlistDecodeBudgetFailure(cause))
        return err(plistDecodeBudgetError(cause, maxDecodedBytes));
      return err(plistOutputError(cause));
    }
  }
  const parsed = projectPlistXml(
    output,
    "plutil XML conversion was not a readable plist",
  );
  return !parsed.ok
    ? parsed
    : ok({
        ...parsed.value,
        limitations: [
          'plutil cannot express this plist as JSON, so it was decoded from plutil\'s XML conversion; data and date values are typed objects such as { "$plist_type": "data", "base64": ... }.',
          ...parsed.value.limitations,
        ],
      });
};

/** Decode original XML bytes with their own numeric types and no conversion claim. */
export const parsePlistXmlSource = (
  bytes: Buffer,
  maxDecodedBytes: number = DEFAULT_NATIVE_PLIST_DECODE_BYTES,
): Result<ParsedPlist, PlistParseError | XmlPlistTextDecodeError> => {
  try {
    const { text } = preflightXmlPlistBytes(bytes, maxDecodedBytes, {
      numberProjection: true,
      budget: "the native plist decode budget",
      dtdMessage: NATIVE_XML_DTD_MESSAGE,
    });
    return projectPlistXml(text);
  } catch (cause: unknown) {
    if (cause instanceof XmlPlistTextDecodeError) return err(cause);
    if (isPlistInternalDtdFailure(cause))
      return err(plistInternalDtdError(cause));
    if (isPlistDecodeBudgetFailure(cause))
      return err(plistDecodeBudgetError(cause, maxDecodedBytes));
    return err(plistOutputError(cause));
  }
};

const projectPlistXml = (
  output: string,
  failureReason?: string,
): Result<ParsedPlist, PlistParseError> => {
  let projected: ProjectedPlistValue;
  let literals: PlistNumberLiterals;
  let duplicateKeys: PlistDuplicateKeys;
  try {
    const decoded = parseXmlPropertyList(
      output,
      MAX_NATIVE_PLIST_NESTING_DEPTH,
    );
    literals = decoded.numberLiterals;
    duplicateKeys = decoded.duplicateKeys;
    projected = projectPlistValue(
      decoded.value,
      undefined,
      MAX_NATIVE_PLIST_NESTING_DEPTH,
    );
  } catch (cause: unknown) {
    return err(plistOutputError(cause, failureReason));
  }
  // The XML decoder turns <integer> and <real> into numbers before REA sees
  // them, rounding integers beyond the exact range.
  let exactIntegerCount = 0;
  let ambiguousNumberCount = 0;
  const value = mapJsonNumbers(projected.value, (item) => {
    if (!literals.integers.has(item)) return item;
    const source = resolvePlistNumberSource(item, literals);
    if (source.kind !== "integer") {
      ambiguousNumberCount += 1;
      return item;
    }
    exactIntegerCount += 1;
    return { $plist_type: "integer", decimal: source.decimal };
  });
  return ok({
    value,
    bundle: projectPlistBundle(value),
    limitations: [
      ...projectedScalarLimitations(projected),
      ...(literals.incomplete ? [incompletePlistNumberLimitation] : []),
      ...numberLimitations(exactIntegerCount, ambiguousNumberCount),
      ...plistDuplicateKeyLimitations(duplicateKeys),
    ],
  });
};

/** Decode binary plist source bytes before conversion can erase scalar facts. */
export const parsePlistBinary = (
  bytes: Buffer,
  maxDecodedBytes: number = DEFAULT_NATIVE_PLIST_DECODE_BYTES,
): Result<
  ParsedPlist,
  | AnalysisOutputError
  | AnalysisResourceConstraintError
  | UnsupportedBinaryPlistUidError
> => {
  try {
    if (!hasBinaryPlistSignature(bytes))
      throw malformedInput(
        "plist",
        "selected file does not have a binary plist header",
      );
    const expansion = estimateBinaryPlistExpansion(bytes, maxDecodedBytes, {
      budget: "the native plist decode budget",
      numberProjection: true,
      uidProjection: true,
      maximumDepth: MAX_NATIVE_PLIST_NESTING_DEPTH,
    });
    const decoded = decodeBinaryPropertyList(bytes, expansion);
    const projected = projectPlistValue(
      decoded.value,
      undefined,
      MAX_NATIVE_PLIST_NESTING_DEPTH,
    );
    const numbers = createPlistNumberProjection(decoded.numberLiterals);
    const value = numbers.project(projected.value);
    return ok({
      value,
      bundle: projectPlistBundle(value),
      limitations: [
        ...projectedScalarLimitations(projected),
        ...(expansion.datePrecisionOverlapCount === 0
          ? []
          : [
              binaryDatePrecisionOverlapLimitation(
                expansion.datePrecisionOverlapCount,
              ),
            ]),
        ...numbers.limitations(),
        ...plistDuplicateKeyLimitations(decoded.duplicateKeys),
      ],
    });
  } catch (cause: unknown) {
    if (cause instanceof UnsupportedBinaryPlistUidError) return err(cause);
    if (isPlistDecodeBudgetFailure(cause))
      return err(plistDecodeBudgetError(cause, maxDecodedBytes));
    return err(plistOutputError(cause));
  }
};

const projectedScalarLimitations = (
  projected: ProjectedPlistValue,
): string[] => [
  ...(projected.nonFiniteRealCount === 0
    ? []
    : [nonFiniteRealLimitation(projected.nonFiniteRealCount)]),
  ...negativeZeroLimitations(projected.negativeZeroRealCount),
  ...(projected.unknownDateCount === 0
    ? []
    : [unknownDateLimitation(projected.unknownDateCount)]),
  ...(projected.unknownScalarCount === 0
    ? []
    : [unknownScalarLimitation(projected.unknownScalarCount)]),
];

const negativeZeroLimitations = (count: number): string[] =>
  count === 0 ? [] : [negativeZeroRealLimitation(count)];

const numberLimitations = (
  exactIntegerCount: number,
  ambiguousNumberCount: number,
): string[] => [
  ...(exactIntegerCount === 0
    ? []
    : [
        `${String(exactIntegerCount)} integer value(s) exceed the exact range of a JSON number and are reported as { "$plist_type": "integer", "decimal": "<exact digits>" }.`,
      ]),
  ...(ambiguousNumberCount === 0
    ? []
    : [
        `${String(ambiguousNumberCount)} number(s) beyond the exact range of a JSON number are reported as decoded because the XML literal they came from, a rounded <integer> or a <real>, cannot be identified.`,
      ]),
];

const mapJsonNumbers = (
  value: JsonValue,
  map: (item: number) => JsonValue,
): JsonValue => {
  if (typeof value === "number") return map(value);
  if (Array.isArray(value))
    return value.map((item) => mapJsonNumbers(item, map));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        mapJsonNumbers(item, map),
      ]),
    );
  return value;
};

const projectPlistBundle = (value: unknown): PlistBundleMetadata => {
  const object =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const field = (name: string): string | null => {
    if (object === undefined || !Object.hasOwn(object, name)) return null;
    const candidate = object[name];
    return typeof candidate === "string" ? candidate : null;
  };
  return {
    identifier: field("CFBundleIdentifier"),
    executable: field("CFBundleExecutable"),
    name: field("CFBundleName"),
    version: field("CFBundleVersion"),
    short_version: field("CFBundleShortVersionString"),
  };
};
