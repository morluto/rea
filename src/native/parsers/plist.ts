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
  MAX_NATIVE_PLIST_NESTING_DEPTH,
  negativeZeroReal,
  negativeZeroRealLimitation,
  PlistNestingLimitError,
  projectPlistValue,
  projectedScalarLimitations,
  type ProjectedPlistValue,
} from "../../domain/apple/plistValue.js";
import {
  createPlistWrappedScalars,
  markPlistWrappedScalar,
  type PlistWrappedScalars,
} from "../../domain/apple/plistSourceKind.js";
import { parseXmlPropertyList } from "../../domain/propertyListKeys.js";
import { xmlElementDepthConstraint } from "../../domain/xmlDocument.js";
import {
  malformedInput,
  type ParseFailureError,
} from "../../domain/parseFailure.js";
import { InternalInvariantError } from "../../domain/internalInvariant.js";
import { err, ok, type Result } from "../../domain/result.js";
import { asRecord } from "../../kernel/isRecord.js";

import {
  incompletePlistNumberLimitation,
  createPlistNumberProjection,
  resolvePlistNumberSource,
  withoutDecodedPlistIntegers,
  type PlistNumberLiterals,
} from "../../domain/apple/plistNumbers.js";
import { UnsupportedBinaryPlistUidError } from "../../domain/apple/plistScalars.js";
import {
  estimateBinaryPlistExpansion,
  isPlistDecodeBudgetFailure,
  preflightPropertyListDecode,
} from "../../domain/apple/propertyListDecodeBudget.js";
import { hasBinaryPlistSignature } from "../../domain/apple/appleArchiveFormat.js";
import {
  decodeXmlPlistText,
  XmlPlistTextDecodeError,
} from "../../domain/propertyListXmlText.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import {
  projectCarPlayInfoPlist,
  type CarPlayInfoPlist,
} from "../../domain/apple/carPlay.js";
import { errorMessage } from "../../kernel/errorMessage.js";

/**
 * Input ceiling matches native command output; projection is bounded separately.
 * Provisional byte allowance. This release has no runtime override.
 */
export const MAX_NATIVE_PLIST_BYTES = 64 * 1024 * 1024;
/** Provisional decode allowance. This release has no runtime override. */
const MAX_NATIVE_PLIST_DECODE_BYTES = 64 * 1024 * 1024;

/** Recovery for the fixed source-size ceiling. */
export const nativePlistInputAllowance = () =>
  fixedAllowanceOptions("The native plist input allowance", "input", {
    limit: MAX_NATIVE_PLIST_BYTES,
    unit: "bytes",
  });

/** Stable bundle metadata projected from one plist value. */
export interface PlistBundleMetadata {
  readonly identifier: string | null;
  readonly executable: string | null;
  readonly name: string | null;
  readonly version: string | null;
  readonly short_version: string | null;
}

/** One decoded plist with bundle metadata, CarPlay facts and limitations. */
export interface ParsedPlist {
  readonly value: unknown;
  readonly bundle: PlistBundleMetadata;
  readonly carplay: CarPlayInfoPlist;
  readonly limitations: readonly string[];
  /** Producer-identity marks for projected scalar wrappers in `value`. */
  readonly wrappedScalars: PlistWrappedScalars;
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
  project(xmlConversion?: string): Result<ParsedPlist, PlistParseError>;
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

const plistDecodeBudgetError = (
  cause: ParseFailureError<"limit">,
  encoding: "XML" | "binary",
): AnalysisResourceConstraintError =>
  parseLimitConstraint(
    "inspect_plist",
    "memory",
    cause,
    fixedAllowanceOptions(
      `The native ${encoding} plist decode allowance`,
      "parser",
      { limit: MAX_NATIVE_PLIST_DECODE_BYTES, unit: "bytes" },
    ),
  );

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
    project: (xmlConversion) => projectPlistJsonAttempt(decoded, xmlConversion),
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
): Result<ParsedPlist, PlistParseError> => {
  let numbers: ReturnType<typeof nativePlistNumbers>;
  let negativeZeroRealCount = 0;
  const wrappedScalars = createPlistWrappedScalars();
  const project = (item: unknown, depth: number): unknown => {
    if (depth > MAX_NATIVE_PLIST_NESTING_DEPTH)
      throw new PlistNestingLimitError(MAX_NATIVE_PLIST_NESTING_DEPTH);
    // A plist integer has no signed zero, so -0 can only come from a real.
    if (typeof item === "number" && Object.is(item, -0)) {
      negativeZeroRealCount += 1;
      return markPlistWrappedScalar(wrappedScalars, negativeZeroReal());
    }
    if (item instanceof PlistJsonIntegerLiteral) {
      const projected = numbers.project(item.value, item.digits);
      return typeof projected === "object" && projected !== null
        ? markPlistWrappedScalar(wrappedScalars, projected)
        : projected;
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
    numbers = nativePlistNumbers(
      xmlConversion === undefined
        ? undefined
        : parseXmlPropertyList(xmlConversion, MAX_NATIVE_PLIST_NESTING_DEPTH)
            .numberLiterals,
      wrappedScalars,
    );
    if (!attempt.ok) return err(plistOutputError(attempt.error));
    value = project(attempt.value, 0);
  } catch (cause: unknown) {
    return err(plistOutputError(cause));
  }
  return ok({
    value,
    bundle: projectPlistBundle(value),
    carplay: projectCarPlayInfoPlist(value, wrappedScalars),
    limitations: [
      ...negativeZeroLimitations(negativeZeroRealCount),
      ...numbers.limitations(),
    ],
    wrappedScalars,
  });
};

/**
 * Parse plutil XML output for a plist that JSON cannot express, such as one
 * containing data, dates, or non-finite reals.
 */
export const parsePlistXml = (
  output: string,
): Result<ParsedPlist, PlistParseError> => {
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
): Result<ParsedPlist, PlistParseError | XmlPlistTextDecodeError> => {
  try {
    const text = decodeXmlPlistText(bytes);
    preflightPropertyListDecode(bytes, MAX_NATIVE_PLIST_DECODE_BYTES, text, {
      numberProjection: true,
      budget: "the native plist decode budget",
    });
    return projectPlistXml(text);
  } catch (cause: unknown) {
    if (cause instanceof XmlPlistTextDecodeError) return err(cause);
    if (isPlistDecodeBudgetFailure(cause))
      return err(plistDecodeBudgetError(cause, "XML"));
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
  const wrappedScalars = createPlistWrappedScalars();
  try {
    const decoded = parseXmlPropertyList(
      output,
      MAX_NATIVE_PLIST_NESTING_DEPTH,
    );
    literals = decoded.numberLiterals;
    duplicateKeys = decoded.duplicateKeys;
    projected = projectPlistValue(
      decoded.value,
      (wrapped) => {
        markPlistWrappedScalar(wrappedScalars, wrapped);
      },
      MAX_NATIVE_PLIST_NESTING_DEPTH,
    );
  } catch (cause: unknown) {
    return err(plistOutputError(cause, failureReason));
  }
  // The XML decoder turns <integer> and <real> into numbers before REA sees
  // them, rounding integers beyond the exact range.
  const numbers = nativePlistNumbers(literals, wrappedScalars);
  const value = mapJsonNumbers(
    projected.value,
    (item) => (literals.integers.has(item) ? numbers.project(item) : item),
    wrappedScalars,
  );
  const carplay = projectCarPlayInfoPlist(value, wrappedScalars);
  return ok({
    value,
    bundle: projectPlistBundle(value),
    carplay,
    limitations: [
      ...projectedScalarLimitations(projected),
      ...numbers.limitations(),
      ...plistDuplicateKeyLimitations(duplicateKeys),
    ],
    wrappedScalars,
  });
};

/** Decode binary plist source bytes before conversion can erase scalar facts. */
export const parsePlistBinary = (
  bytes: Buffer,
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
    const expansion = estimateBinaryPlistExpansion(
      bytes,
      MAX_NATIVE_PLIST_DECODE_BYTES,
      {
        budget: "the native plist decode budget",
        numberProjection: true,
        uidProjection: true,
        maximumDepth: MAX_NATIVE_PLIST_NESTING_DEPTH,
      },
    );
    const decoded = decodeBinaryPropertyList(bytes, expansion, undefined, {
      exactIntegers: true,
    });
    const decodedIntegers: string[] = [];
    const wrappedScalars = createPlistWrappedScalars();
    const projected = projectPlistValue(
      decoded.value,
      (wrapped) => {
        markPlistWrappedScalar(wrappedScalars, wrapped);
        if (
          wrapped.$plist_type === "integer" &&
          typeof wrapped.decimal === "string"
        )
          decodedIntegers.push(wrapped.decimal);
      },
      MAX_NATIVE_PLIST_NESTING_DEPTH,
    );
    const numbers = createPlistNumberProjection(
      withoutDecodedPlistIntegers(decoded.numberLiterals, decodedIntegers),
      wrappedScalars,
    );
    const value = numbers.project(projected.value);
    const carplay = projectCarPlayInfoPlist(value, wrappedScalars);
    return ok({
      value,
      bundle: projectPlistBundle(value),
      carplay,
      limitations: [
        ...projectedScalarLimitations(projected),
        ...(expansion.datePrecisionOverlapCount === 0
          ? []
          : [
              binaryDatePrecisionOverlapLimitation(
                expansion.datePrecisionOverlapCount,
              ),
            ]),
        ...numbers.limitations(decodedIntegers.length),
        ...plistDuplicateKeyLimitations(decoded.duplicateKeys),
      ],
      wrappedScalars,
    });
  } catch (cause: unknown) {
    if (cause instanceof UnsupportedBinaryPlistUidError) return err(cause);
    if (isPlistDecodeBudgetFailure(cause))
      return err(plistDecodeBudgetError(cause, "binary"));
    return err(plistOutputError(cause));
  }
};

const negativeZeroLimitations = (count: number): string[] =>
  count === 0 ? [] : [negativeZeroRealLimitation(count)];

const nativePlistNumbers = (
  literals: PlistNumberLiterals | undefined,
  wrappedScalars?: PlistWrappedScalars,
) => {
  let exactIntegerCount = 0;
  let ambiguousNumberCount = 0;
  return {
    project(value: number, digits?: string): JsonValue {
      const source = resolvePlistNumberSource(value, literals, digits);
      if (source.kind === "integer") {
        exactIntegerCount++;
        const wrapper: JsonValue = {
          $plist_type: "integer",
          decimal: source.decimal,
        };
        if (wrappedScalars === undefined) return wrapper;
        if (typeof wrapper !== "object" || wrapper === null) return wrapper;
        return markPlistWrappedScalar(wrappedScalars, wrapper);
      }
      if (source.kind === "unknown") ambiguousNumberCount++;
      return value;
    },
    limitations: () => [
      ...(literals?.incomplete ? [incompletePlistNumberLimitation] : []),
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
    ],
  };
};

const mapJsonNumbers = (
  value: JsonValue,
  map: (item: number) => JsonValue,
  wrappedScalars?: PlistWrappedScalars,
): JsonValue => {
  if (typeof value === "number") return map(value);
  if (Array.isArray(value))
    return value.map((item) => mapJsonNumbers(item, map, wrappedScalars));
  if (value !== null && typeof value === "object") {
    if (wrappedScalars?.has(value) === true) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        mapJsonNumbers(item, map, wrappedScalars),
      ]),
    );
  }
  return value;
};

const projectPlistBundle = (value: unknown): PlistBundleMetadata => {
  const object = asRecord(value);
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
