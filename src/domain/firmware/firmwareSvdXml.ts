import type { Element } from "@xmldom/xmldom";
import { Budget } from "../budget.js";
import { decodeLimit, malformedInput } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  parseXmlDocumentWithinNodeLimit,
  type XmlParseFailure,
} from "../xmlDocument.js";

export interface SvdParseOptions {
  readonly maxXmlNodes?: number;
  readonly maxExpandedChars?: number;
}

/** Read the CMSIS-SVD device element under the caller's XML node limit. */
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

/** Charge materialized CMSIS-SVD metadata against the expansion allowance. */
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
