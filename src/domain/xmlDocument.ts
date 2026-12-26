import {
  DOMParser,
  onErrorStopParsing,
  type Document,
  type Element,
  type Node,
} from "@xmldom/xmldom";
import { SaxesParser, type SaxesStartTagNS, type SaxesTagNS } from "saxes";
import { err, ok, type Result } from "./result.js";
import {
  decodeLimit,
  isHostLimitFailure,
  malformedInput,
  ParseFailureError,
  unsupportedInput,
} from "./parseFailure.js";
import {
  fixedAllowanceOptions,
  type FixedAllowance,
} from "./fixedAllowanceRemediation.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "./parseFailureAnalysisError.js";

export const XML_LINE_ENDING = /\r\n?|\n/gu;

export const parseTrueFalseText = (value: string | null): boolean | null => {
  const folded = value?.toLowerCase();
  if (folded === "true") return true;
  if (folded === "false") return false;
  return null;
};

export const isXmlElement = (node: Node | null): node is Element =>
  node !== null && node.nodeType === 1;

export const isUnqualifiedXmlElement = (node: Node | null): node is Element =>
  isXmlElement(node) && node.namespaceURI === null;

export function* iterateXmlChildElements(
  element: Element,
  local?: string,
  namespace?: string,
): Generator<Element, undefined> {
  for (
    let child = element.firstChild;
    child !== null;
    child = child.nextSibling
  ) {
    if (
      isXmlElement(child) &&
      (local === undefined || child.localName === local) &&
      (namespace === undefined || (child.namespaceURI ?? "") === namespace)
    )
      yield child;
  }
}

export const xmlChildElements = (element: Element): Element[] => [
  ...iterateXmlChildElements(element),
];

export const xmlChildrenNamed = (
  element: Element,
  local: string,
  namespace?: string,
): Element[] => [...iterateXmlChildElements(element, local, namespace)];

export const xmlFirstChildNamed = (
  element: Element,
  local: string,
  namespace?: string,
): Element | undefined =>
  iterateXmlChildElements(element, local, namespace).next().value;

export const xmlFirstChildTrimmedText = (
  element: Element,
  local: string,
): string | null =>
  xmlFirstChildNamed(element, local)?.textContent?.trim() || null;

export const xmlTrimmedAttribute = (
  element: Element,
  name: string,
  { trim = true }: { readonly trim?: boolean } = {},
): string | null => {
  const value = element.getAttribute(name);
  if (value === null) return null;
  return trim ? value.trim() || null : value;
};

const directTextOrNull = (node: Node): string | null => {
  const parts: string[] = [];
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.nodeType === 3 || child.nodeType === 4)
      parts.push(child.nodeValue ?? "");
  }
  return parts.length === 0 ? null : parts.join("");
};

export const xmlDirectText = (node: Node): string =>
  directTextOrNull(node) ?? "";

export const xmlTrimmedDirectText = (
  element: Element | undefined,
  { trim = true }: { readonly trim?: boolean } = {},
): string | null => {
  const text = element === undefined ? null : directTextOrNull(element);
  return trim ? text?.trim() || null : text;
};

const XML_FORMAT = "xml";

export const XML_ELEMENT_DEPTH_LIMIT = 1024;

export const XML_ELEMENT_DEPTH_ALLOWANCE = {
  name: "The XML element depth allowance",
  kind: "parser",
  limit: XML_ELEMENT_DEPTH_LIMIT,
  unit: "levels",
} as const satisfies FixedAllowance & {
  readonly limit: number;
  readonly unit: string;
};

const xmlDepthRecovery = fixedAllowanceOptions(
  XML_ELEMENT_DEPTH_ALLOWANCE.name,
  XML_ELEMENT_DEPTH_ALLOWANCE.kind,
  {
    limit: XML_ELEMENT_DEPTH_ALLOWANCE.limit,
    unit: XML_ELEMENT_DEPTH_ALLOWANCE.unit,
  },
);

export type XmlParseFailure =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

const notWellFormed = (cause?: unknown): ParseFailureError<"malformed"> =>
  malformedInput(
    XML_FORMAT,
    `XML is not well-formed${cause instanceof Error ? `: ${cause.message}` : ""}`,
    { cause },
  );

const unsupportedDoctype = (
  field: "doctype" | "internal-subset",
): ParseFailureError<"unsupported"> =>
  unsupportedInput(
    XML_FORMAT,
    field === "doctype"
      ? "XML document types are unsupported"
      : "XML document type internal subsets are unsupported",
    { field },
  );

const isXmlFailure = (cause: unknown): cause is XmlParseFailure =>
  cause instanceof ParseFailureError &&
  cause.failure.format === XML_FORMAT &&
  (cause.kind === "malformed" ||
    cause.kind === "unsupported" ||
    cause.kind === "limit");

const xmlDepthLimit = (depth: number): ParseFailureError<"limit"> =>
  decodeLimit(
    XML_FORMAT,
    `XML element depth exceeds ${String(XML_ELEMENT_DEPTH_LIMIT)}. This release has no runtime override for this ceiling.`,
    {
      name: "xml-element-depth",
      maximum: XML_ELEMENT_DEPTH_LIMIT,
      required: depth,
    },
  );

export const isXmlElementDepthLimit = (
  cause: unknown,
): cause is ParseFailureError<"limit"> =>
  isParseLimit(cause, XML_FORMAT) &&
  cause.failure.limit.name === "xml-element-depth";

export const xmlElementDepthConstraint = (
  operation: string,
  path: string | undefined,
  cause: unknown,
) => {
  if (!isXmlElementDepthLimit(cause)) return undefined;
  return parseLimitConstraint(operation, "memory", cause, {
    ...(path === undefined ? {} : { path }),
    ...xmlDepthRecovery,
  });
};

const xmlFailure = (cause: unknown): XmlParseFailure =>
  isXmlFailure(cause) ? cause : notWellFormed(cause);

const declaresInternalSubset = (declaration: string): boolean =>
  declaration.replace(/"[^"]*"|'[^']*'/gu, "").includes("[");

const NAME_START = String.raw`:A-Z_a-z\u{C0}-\u{D6}\u{D8}-\u{F6}\u{F8}-\u{2FF}\u{370}-\u{37D}\u{37F}-\u{1FFF}\u{200C}\u{200D}\u{2070}-\u{218F}\u{2C00}-\u{2FEF}\u{3001}-\u{D7FF}\u{F900}-\u{FDCF}\u{FDF0}-\u{FFFD}\u{10000}-\u{EFFFF}`;
const NAME_MORE = String.raw`\-.0-9\u{B7}\u{300}-\u{36F}\u{203F}\u{2040}`;
export const XML_ELEMENT_OPENING = String.raw`<[${NAME_START}][${NAME_START}${NAME_MORE}]*(?=[ \t\r\n]|/?>)`;
const XML_OPENING = new RegExp(
  `^(?:<\\?xml\\b|<!DOCTYPE\\b|${XML_ELEMENT_OPENING})`,
  "u",
);

export const opensLikeXml = (source: string): boolean =>
  XML_OPENING.test(source);

const PUBID = String.raw`\n\r a-zA-Z0-9\-()+,./:=?;!*#@$_%`;
const SPACE = String.raw`[ \t\r\n]`;

const EXTERNAL_DOCTYPE = new RegExp(
  `^${SPACE}+[${NAME_START}][${NAME_START}${NAME_MORE}]*` +
    `(?:${SPACE}+(?:SYSTEM|PUBLIC${SPACE}+(?:"[${PUBID}']*"|'[${PUBID}]*'))` +
    `${SPACE}+(?:"[^"]*"|'[^']*'))?${SPACE}*$`,
  "u",
);

type DoctypePolicy = "allow" | "reject" | "external";

const checkXmlSyntax = (
  source: string,
  doctype: DoctypePolicy,
  listen?: (syntax: SaxesParser<{ xmlns: true }>) => void,
  nameSupported?: (name: string) => boolean,
): void => {
  const syntax = new SaxesParser({
    xmlns: true,
    defaultXMLVersion: "1.0",
    forceXMLVersion: true,
  });
  let depth = 0;
  const openHandlers: ((tag: SaxesStartTagNS) => void)[] = [];
  const closeHandlers: ((...args: readonly unknown[]) => void)[] = [];
  syntax.on("opentagstart", (tag) => {
    depth += 1;
    if (depth > XML_ELEMENT_DEPTH_LIMIT) throw xmlDepthLimit(depth);
    for (const handler of openHandlers) handler(tag);
  });
  syntax.on("closetag", (...args: readonly unknown[]) => {
    for (const handler of closeHandlers) handler(...args);
    if (depth > 0) depth -= 1;
  });
  const install = syntax.on.bind(syntax);
  const remove = syntax.off.bind(syntax);
  syntax.on = ((name, handler) => {
    if (name === "opentagstart") {
      openHandlers.push(handler as (tag: SaxesStartTagNS) => void);
      return;
    }
    if (name === "closetag") {
      closeHandlers.push(handler as (...args: readonly unknown[]) => void);
      return;
    }
    install(name, handler);
  }) as typeof syntax.on;
  syntax.off = ((name) => {
    if (name === "opentagstart") {
      openHandlers.length = 0;
      return;
    }
    if (name === "closetag") {
      closeHandlers.length = 0;
      return;
    }
    remove(name);
  }) as typeof syntax.off;
  listen?.(syntax);
  const checkName = (name: string) => {
    if (nameSupported !== undefined && !nameSupported(name))
      throw notWellFormed();
  };
  if (nameSupported !== undefined) {
    syntax.on("opentagstart", (tag) => checkName(tag.name));
    syntax.on("attribute", (attribute) => checkName(attribute.name));
    syntax.on("processinginstruction", (instruction) =>
      checkName(instruction.target),
    );
  }
  if (doctype !== "allow")
    syntax.on("doctype", (declaration) => {
      if (doctype === "reject") throw unsupportedDoctype("doctype");
      if (declaresInternalSubset(declaration))
        throw unsupportedDoctype("internal-subset");
      if (!EXTERNAL_DOCTYPE.test(declaration)) throw notWellFormed();
      checkName(declaration.trimStart().split(/[ \t\r\n]/u, 1)[0] ?? "");
    });
  syntax.write(source).close();
};

export const isWellFormedXml = (
  source: string,
  policy: {
    readonly doctype: Exclude<DoctypePolicy, "allow">;
    readonly nameSupported?: (name: string) => boolean;
  },
): boolean => {
  try {
    checkXmlSyntax(source, policy.doctype, undefined, policy.nameSupported);
    return true;
  } catch {
    return false;
  }
};

export interface XmlElementFacts {
  readonly uri: string;
  readonly local: string;
  readonly attribute: (uri: string, local: string) => string | undefined;
}

export const xmlElementRanges = (
  source: string,
  select: (element: XmlElementFacts) => boolean,
  policy: { readonly doctype: Exclude<DoctypePolicy, "allow"> },
): Result<
  readonly { readonly start: number; readonly end: number }[],
  XmlParseFailure
> => {
  const ranges: { start: number; end: number }[] = [];
  let start = 0;
  let selectedDepth = 0;
  try {
    checkXmlSyntax(source, policy.doctype, (syntax) => {
      syntax.on("opentagstart", () => {
        if (selectedDepth > 0) selectedDepth += 1;
        else start = source.lastIndexOf("<", syntax.position - 1);
      });
      syntax.on("opentag", (tag: SaxesTagNS) => {
        if (selectedDepth > 0) return;
        const picked = select({
          uri: tag.uri,
          local: tag.local,
          attribute: (uri, local) =>
            Object.values(tag.attributes).find(
              (attribute) => attribute.uri === uri && attribute.local === local,
            )?.value,
        });
        if (picked) selectedDepth = 1;
      });
      syntax.on("closetag", () => {
        if (selectedDepth === 0) return;
        selectedDepth -= 1;
        if (selectedDepth === 0) ranges.push({ start, end: syntax.position });
      });
    });
    return ok(ranges);
  } catch (cause: unknown) {
    return err(xmlFailure(cause));
  }
};

export const xmlPrefixHasElement = (
  prefix: string,
  matches: (
    element: { readonly uri: string; readonly local: string },
    depth: number,
  ) => boolean,
): boolean => {
  let depth = 0;
  let matched = false;
  try {
    checkXmlSyntax(prefix, "reject", (syntax) => {
      syntax.on("opentag", (tag: SaxesTagNS) => {
        depth += 1;
        matched ||= matches({ uri: tag.uri, local: tag.local }, depth);
      });
      syntax.on("closetag", () => {
        depth -= 1;
      });
    });
  } catch (cause: unknown) {
    if (isHostLimitFailure(cause)) throw cause;
  }
  return matched;
};

export const xmlAttributeQuoteRanges = (
  source: string,
): Result<
  readonly { readonly start: number; readonly end: number }[],
  {
    readonly error: XmlParseFailure;
    readonly ranges: readonly {
      readonly start: number;
      readonly end: number;
    }[];
    readonly examined: number;
  }
> => {
  const ranges: { start: number; end: number }[] = [];
  let reader: SaxesParser<{ xmlns: true }> | undefined;
  try {
    checkXmlSyntax(source, "allow", (syntax) => {
      reader = syntax;
      syntax.on("attribute", () => {
        const end = syntax.position - 1;
        const quote = source[end];
        if (quote !== '"' && quote !== "'") throw notWellFormed();
        const start = source.lastIndexOf(quote, end - 1);
        if (start < 0) throw notWellFormed();
        ranges.push({ start, end });
      });
    });
    return ok(ranges);
  } catch (cause: unknown) {
    return err({
      error: xmlFailure(cause),
      ranges,
      examined: Math.max(0, (reader?.position ?? 0) - 1),
    });
  }
};

class StopXmlNodeCount extends Error {}

type XmlLineEndings = "preserve" | "normalize";

interface XmlNodeLimitFailure {
  readonly kind: "node-limit";
  readonly maximum: number;
  readonly required: number;
}

export const parseXmlDocumentWithinNodeLimit = (
  source: string,
  policy: {
    readonly maximumNodes: number;
    readonly lineEndings: XmlLineEndings;
  },
): Result<Document, XmlParseFailure | XmlNodeLimitFailure> => {
  let nodes = 0;
  let doctypeSeen = false;
  let failure: XmlParseFailure | undefined;
  const count = () => {
    nodes += 1;
    if (nodes > policy.maximumNodes) throw new StopXmlNodeCount();
  };
  try {
    checkXmlSyntax(source, "allow", (syntax) => {
      syntax.on("error", (cause) => {
        throw notWellFormed(cause);
      });
      syntax.on("doctype", () => {
        doctypeSeen = true;
      });
      syntax.on("opentagstart", count);
      syntax.on("attribute", count);
      syntax.on("text", count);
      syntax.on("cdata", count);
      syntax.on("comment", count);
      syntax.on("processinginstruction", count);
    });
  } catch (cause: unknown) {
    if (cause instanceof StopXmlNodeCount)
      return err({
        kind: "node-limit",
        maximum: policy.maximumNodes,
        required: nodes,
      });
    if (!isXmlFailure(cause)) throw cause;
    failure = cause;
  }
  if (doctypeSeen) return err(unsupportedDoctype("doctype"));
  return failure === undefined
    ? buildXmlDocument(source, policy.lineEndings)
    : err(failure);
};

export const parseXmlDocument = (
  source: string,
  policy: {
    readonly doctype: DoctypePolicy;
    readonly lineEndings: XmlLineEndings;
    readonly nameSupported?: (name: string) => boolean;
  },
): Result<Document, XmlParseFailure> => {
  try {
    checkXmlSyntax(source, policy.doctype, undefined, policy.nameSupported);
  } catch (cause: unknown) {
    return err(xmlFailure(cause));
  }
  return buildXmlDocument(source, policy.lineEndings);
};

const buildXmlDocument = (
  source: string,
  lineEndings: XmlLineEndings,
): Result<Document, XmlParseFailure> => {
  try {
    return ok(
      new DOMParser({
        normalizeLineEndings:
          lineEndings === "preserve"
            ? (text) => text
            : (text) => text.replace(XML_LINE_ENDING, "\n"),
        onError: onErrorStopParsing,
      }).parseFromString(source, "application/xml"),
    );
  } catch (cause: unknown) {
    return err(xmlFailure(cause));
  }
};

export interface DeclaredDocumentType {
  readonly name: string;
  readonly publicId: string | null;
  readonly systemId: string | null;
}

const literalValue = (literal: string): string | null =>
  literal === "" ? null : literal.slice(1, -1);

export const declaredDocumentType = (
  document: Document,
): DeclaredDocumentType | undefined => {
  const doctype = document.doctype;
  if (doctype === null) return undefined;
  const publicId = literalValue(doctype.publicId);
  return {
    name: doctype.name,
    publicId:
      publicId === null
        ? null
        : publicId.replace(/[ \r\n]+/gu, " ").replace(/^ | $/gu, ""),
    systemId: literalValue(doctype.systemId),
  };
};
