import type { Document, Node } from "@xmldom/xmldom";
import { MAX_PLIST_DEPTH, PlistNestingLimitError } from "./apple/plistValue.js";
import { err, ok, type Result } from "./result.js";
import { type ParseFailureError, unsupportedInput } from "./parseFailure.js";
import { parseXmlDocument, XML_LINE_ENDING } from "./xmlDocument.js";
import {
  decodeXmlPlistData,
  XmlPlistDataError,
} from "./propertyListXmlData.js";

interface ScalarSpan {
  readonly start: number;
  readonly end: number;
  readonly selfClosing: boolean;
}

const scalarSourceUnlocated = (): ParseFailureError<"unsupported"> =>
  unsupportedInput(
    "xml-plist",
    "Cannot locate XML plist scalar in its original source",
    { undecodedContent: true },
  );

export const readXmlPlistSource = (
  text: string,
  maximumDepth = MAX_PLIST_DEPTH,
) => {
  const parsed = parseXmlDocument(text, {
    doctype: "allow",
    lineEndings: "preserve",
  });
  if (!parsed.ok) throw parsed.error;
  const document = parsed.value;
  const lineEndings = new RegExp(XML_LINE_ENDING);
  let line = 1;
  let lineStart = 0;
  const readSpan = (node: Node): Result<ScalarSpan, "source-location"> => {
    if (node.lineNumber === undefined || node.columnNumber === undefined)
      return err("source-location");
    while (line < node.lineNumber) {
      const ending = lineEndings.exec(text);
      if (ending === null) return err("source-location");
      lineStart = ending.index + ending[0].length;
      line += 1;
    }
    if (line !== node.lineNumber) return err("source-location");
    const start = lineStart + node.columnNumber - 1;
    const openingEnd = openingTagEnd(text, start);
    if (openingEnd < 0 || text[start] !== "<") return err("source-location");
    const selfClosing = text[openingEnd - 1] === "/";
    const end = selfClosing
      ? openingEnd + 1
      : closingTagStart(text, openingEnd + 1);
    return end < 0
      ? err("source-location")
      : ok({ start: openingEnd + 1, end, selfClosing });
  };
  const spans = collectXmlPlistScalarSpans(document, readSpan, maximumDepth);
  return {
    document,
    scalarLiteral(
      node: Node,
    ): Result<string, ParseFailureError<"unsupported">> {
      const span = spans.get(node);
      return span?.ok === true
        ? ok(text.slice(span.value.start, span.value.end))
        : err(scalarSourceUnlocated());
    },
    dataValue(node: Node): Result<Uint8Array, XmlPlistDataError> {
      const span = spans.get(node);
      if (node.nodeName !== "data" || span === undefined)
        return err(new XmlPlistDataError("source-location"));
      if (!span.ok) return err(new XmlPlistDataError(span.error));
      for (
        let child = node.firstChild;
        child !== null;
        child = child.nextSibling
      )
        if (child.nodeType !== child.TEXT_NODE)
          return err(new XmlPlistDataError("markup"));
      if (span.value.selfClosing)
        return err(new XmlPlistDataError("empty-element"));
      return decodeXmlPlistData(text.slice(span.value.start, span.value.end));
    },
  };
};

const openingTagEnd = (source: string, start: number): number => {
  let quote: string | undefined;
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === ">") return cursor;
  }
  return -1;
};

const closingTagStart = (source: string, contentStart: number): number => {
  let depth = 1;
  let cursor = contentStart;
  while (cursor < source.length) {
    const start = source.indexOf("<", cursor);
    if (start < 0) return -1;
    const delimiter = source.startsWith("<!--", start)
      ? "-->"
      : source.startsWith("<![CDATA[", start)
        ? "]]>"
        : source.startsWith("<?", start)
          ? "?>"
          : undefined;
    if (delimiter !== undefined) {
      const end = source.indexOf(delimiter, start + 2);
      if (end < 0) return -1;
      cursor = end + delimiter.length;
      continue;
    }
    const end = openingTagEnd(source, start);
    if (end < 0) return -1;
    if (source[start + 1] === "/") {
      depth -= 1;
      if (depth === 0) return start;
    } else if (source[end - 1] !== "/") depth += 1;
    cursor = end + 1;
  }
  return -1;
};

const PLIST_LEXICAL_SCALARS = new Set([
  "data",
  "integer",
  "real",
  "date",
  "true",
  "false",
]);

const PLIST_CONTAINER_ELEMENTS = new Set(["plist", "dict", "array"]);

const collectXmlPlistScalarSpans = (
  document: Document,
  readSpan: (node: Node) => Result<ScalarSpan, "source-location">,
  maximumDepth: number,
): WeakMap<Node, Result<ScalarSpan, "source-location">> => {
  const spans = new WeakMap<Node, Result<ScalarSpan, "source-location">>();
  const root = document.documentElement;
  if (root === null) return spans;
  const pending: Array<{ node: Node; depth: number }> = [
    { node: root, depth: -1 },
  ];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry === undefined) break;
    const { node, depth } = entry;
    if (node.nextSibling !== null)
      pending.push({ node: node.nextSibling, depth });
    if (node.nodeType !== node.ELEMENT_NODE) continue;
    if (node.nodeName !== "key" && depth > maximumDepth)
      throw new PlistNestingLimitError(maximumDepth);
    if (PLIST_LEXICAL_SCALARS.has(node.nodeName))
      spans.set(node, readSpan(node));
    if (PLIST_CONTAINER_ELEMENTS.has(node.nodeName) && node.firstChild !== null)
      pending.push({ node: node.firstChild, depth: depth + 1 });
  }
  return spans;
};
