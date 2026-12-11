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

/** Select the peripheral declarations and effective expansion allowance. */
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
    deviceEl: root.value,
    peripheralsEl: xmlFirstChildNamed(root.value, "peripherals"),
    maxExpandedChars,
  });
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
