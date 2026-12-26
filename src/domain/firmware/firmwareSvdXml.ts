import type { Element } from "@xmldom/xmldom";
import { Budget } from "../budget.js";
import { decodeLimit, malformedInput } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  parseXmlDocumentWithinNodeLimit,
  xmlFirstChildNamed,
  type XmlParseFailure,
} from "../xmlDocument.js";
import { SVD_PARAMETER_BUDGETS } from "./firmwareSvdBudgets.js";

export interface SvdParseOptions {
  readonly maxXmlNodes?: number;
  readonly maxExpandedChars?: number;
}

const stripSvdLeadingZeros = (digits: string): string => {
  let idx = 0;
  while (idx < digits.length - 1 && digits.charCodeAt(idx) === 0x30) {
    idx += 1;
  }
  return digits.slice(idx);
};

const SVD_INTEGER =
  /^\+?(?:0[xX]([0-9a-fA-F]+)|#([01]+)|([0-9]+))([kmgtKMGT]?)$/u;

const SVD_SUFFIX_MULTIPLIERS = new Map<string, bigint>([
  ["", 1n],
  ["k", 1024n],
  ["K", 1024n],
  ["m", 1024n ** 2n],
  ["M", 1024n ** 2n],
  ["g", 1024n ** 3n],
  ["G", 1024n ** 3n],
  ["t", 1024n ** 4n],
  ["T", 1024n ** 4n],
]);

export interface SvdInteger {
  readonly radix: 2 | 10 | 16;
  readonly digits: string;
  readonly multiplier: bigint;
}

export const readSvdInteger = (text: string): SvdInteger | null => {
  const match = SVD_INTEGER.exec(text.trim());
  if (match === null) return null;
  const multiplier = SVD_SUFFIX_MULTIPLIERS.get(match[4] ?? "");
  if (multiplier === undefined) return null;
  if (match[1] !== undefined) {
    return { radix: 16, digits: stripSvdLeadingZeros(match[1]), multiplier };
  }
  if (match[2] !== undefined) {
    return { radix: 2, digits: stripSvdLeadingZeros(match[2]), multiplier };
  }
  return {
    radix: 10,
    digits: stripSvdLeadingZeros(match[3]!),
    multiplier,
  };
};

export const parseSvdInteger = (
  text: string | null,
  maximum: bigint,
): bigint | null => {
  if (text === null) return null;
  const integer = readSvdInteger(text);
  if (integer === null) return null;
  const { radix, digits, multiplier } = integer;
  if (digits.length > maximum.toString(radix).length) return null;
  const base =
    radix === 16
      ? BigInt(`0x${digits}`)
      : radix === 2
        ? BigInt(`0b${digits}`)
        : BigInt(digits);
  const value = base * multiplier;
  return value <= maximum ? value : null;
};

export const readSvdDeviceElement = (
  xml: string,
  maximumNodes: number,
  limitLabel: "budget" | "ceiling" = "ceiling",
): Result<Element, XmlParseFailure> => {
  const parsed = parseXmlDocumentWithinNodeLimit(xml, {
    maximumNodes,
    lineEndings: "normalize",
  });
  if (!parsed.ok) {
    const failure = parsed.error;
    return "kind" in failure && failure.kind === "node-limit"
      ? err(
          decodeLimit(
            "cmsis-svd",
            `svd_xml exceeded the ${String(failure.maximum)}-node XML ${limitLabel}`,
            { name: "max_svd_xml_nodes", maximum: failure.maximum },
          ),
        )
      : err(failure);
  }
  const root = parsed.value.documentElement;
  return root === null || root.localName !== "device"
    ? err(
        malformedInput("cmsis-svd", "CMSIS-SVD root element must be <device>."),
      )
    : ok(root);
};

export const readSvdPeripherals = (xml: string, options?: SvdParseOptions) => {
  const maxXmlNodes =
    options?.maxXmlNodes ??
    SVD_PARAMETER_BUDGETS.max_svd_xml_nodes.default_value;
  const maxExpandedChars =
    options?.maxExpandedChars ??
    SVD_PARAMETER_BUDGETS.max_svd_expanded_chars.default_value;
  const root = readSvdDeviceElement(xml, maxXmlNodes);
  if (!root.ok) return root;
  return ok({
    peripheralsEl: xmlFirstChildNamed(root.value, "peripherals"),
    maxExpandedChars,
  });
};

export const createSvdExpansionCharge = (
  maximum: number,
  detail: () => string,
) => {
  const budget = new Budget(maximum);
  return (chars: number) =>
    budget.tryCharge(chars)
      ? null
      : decodeLimit("cmsis-svd", detail(), {
          name: "max_svd_expanded_chars",
          maximum,
          required: budget.used + chars,
        });
};

const svdDimIndexToken = (
  dim: number,
  dimIndexRaw: string | null,
): ((index: number) => string) => {
  if (dimIndexRaw !== null && dimIndexRaw.length > 0) {
    if (dimIndexRaw.includes(",")) {
      const parts = dimIndexRaw.split(",", dim + 1);
      if (parts.length === dim) return (index) => parts[index]!.trim();
    }
    const numMatch = /^(\d+)-(\d+)$/u.exec(dimIndexRaw.trim());
    if (numMatch?.[1] && numMatch[2]) {
      const start = Number(numMatch[1]);
      const end = Number(numMatch[2]);
      if (end >= start && end - start + 1 === dim) {
        return (index) => String(start + index);
      }
    }
    const alphaMatch = /^([A-Za-z])-([A-Za-z])$/u.exec(dimIndexRaw.trim());
    if (alphaMatch?.[1] && alphaMatch[2]) {
      const start = alphaMatch[1].codePointAt(0)!;
      const end = alphaMatch[2].codePointAt(0)!;
      if (end >= start && end - start + 1 === dim) {
        return (index) => String.fromCodePoint(start + index);
      }
    }
  }
  return (index) => String(index);
};

const formatSvdDimName = (rawName: string, token: string): string =>
  rawName.includes("%s")
    ? rawName.replaceAll("%s", () => token)
    : `${rawName}${token}`;

export interface SvdDimNames {
  readonly lengthAt: (index: number) => number;
  readonly nameAt: (index: number) => string;
}

export const svdDimNames = (
  rawName: string,
  dim: number,
  dimIndexRaw: string | null,
): SvdDimNames => {
  const tokenAt = svdDimIndexToken(dim, dimIndexRaw);
  const placeholders = rawName.split("%s").length - 1;
  return {
    lengthAt: (index) => {
      const tokenLength = tokenAt(index).length;
      return placeholders === 0
        ? rawName.length + tokenLength
        : rawName.length + placeholders * (tokenLength - 2);
    },
    nameAt: (index) => formatSvdDimName(rawName, tokenAt(index)),
  };
};
