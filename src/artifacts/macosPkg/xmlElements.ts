import type { Element } from "@xmldom/xmldom";
import { xmlChildElements } from "../../domain/xmlDocument.js";

/** Direct child elements with `tagName`, in document order. */
export const childElements = (
  element: Element,
  tagName?: string,
): Element[] => {
  const children = xmlChildElements(element);
  return tagName === undefined
    ? children
    : children.filter((child) => child.tagName === tagName);
};

export const childElement = (
  element: Element,
  tagName: string,
): Element | undefined => childElements(element, tagName)[0];

export const childText = (
  element: Element,
  tagName: string,
): string | undefined =>
  childElement(element, tagName)?.textContent ?? undefined;

export const attributeOf = (element: Element, name: string): string | null => {
  const value = element.getAttribute(name);
  return value === "" ? null : value;
};
