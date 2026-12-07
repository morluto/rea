import {
  defaultTreeAdapter,
  parse,
  type DefaultTreeAdapterTypes,
} from "parse5";

import type {
  JavaScriptSourcePoint,
  JavaScriptSourceRange,
} from "./javascriptStaticAnalysisTypes.js";

interface HtmlScriptReference {
  readonly scriptPath: string;
  /** Null for data blocks and other non-JavaScript script types. */
  readonly scriptType: HtmlInlineScript["scriptType"] | null;
  /**
   * The first base href in effect where this script appears, or null when no
   * base tag precedes it. A base tag only applies to scripts that follow it
   * in the source, as browsers resolve a script against the base URL in
   * effect when the script is prepared.
   */
  readonly baseHref: string | null;
  /** The opening tag's range in parse5 coordinates. */
  readonly location: JavaScriptSourceRange;
}

/** JavaScript written directly in a script element instead of loaded by URL. */
export interface HtmlInlineScript {
  readonly scriptType: "classic" | "module";
  /** The body's range, between the opening and closing tags. */
  readonly location: JavaScriptSourceRange;
  /** The body as the HTML parser decoded it. */
  readonly text: string;
}

/**
 * Inline bodies whose exact locations are retained per HTML file. Every body
 * is still counted; locations beyond this bound are reported as omitted.
 */
export const HTML_INLINE_SCRIPT_LOCATION_LIMIT = 100;

// The JavaScript MIME type essences from the WHATWG MIME Sniffing standard.
const JAVASCRIPT_MIME_TYPES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);

/**
 * Classify a script element's type as HTML "prepare the script element" does.
 * Only a type attribute is whitespace-stripped, and only for the JavaScript
 * MIME check; `module` must match the type string exactly, ignoring ASCII
 * case. Import maps, speculation rules and data blocks are not JavaScript.
 */
const javaScriptType = (
  attrs: readonly { readonly name: string; readonly value: string }[],
): HtmlInlineScript["scriptType"] | null => {
  const type = attrs.find(({ name }) => name === "type");
  const language = attrs.find(({ name }) => name === "language");
  const typeString =
    type !== undefined
      ? type.value
      : language !== undefined && language.value !== ""
        ? `text/${language.value}`
        : "";
  if (typeString === "") return "classic";
  const mimeCandidate =
    type === undefined
      ? typeString
      : typeString.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/gu, "");
  if (JAVASCRIPT_MIME_TYPES.has(asciiLowercase(mimeCandidate)))
    return "classic";
  return asciiLowercase(typeString) === "module" ? "module" : null;
};

const asciiLowercase = (value: string): string =>
  value.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());

/** SVG uses href/XLink and has no HTML language fallback or src attribute. */
const scriptAttributes = (node: DefaultTreeAdapterTypes.Element) => {
  const html = node.namespaceURI === "http://www.w3.org/1999/xhtml";
  const source = html
    ? node.attrs.find(({ name }) => name === "src")
    : (node.attrs.find(
        ({ name, namespace }) => name === "href" && namespace === undefined,
      ) ??
      node.attrs.find(
        ({ name, namespace }) =>
          name === "href" && namespace === "http://www.w3.org/1999/xlink",
      ));
  return {
    source,
    scriptType: javaScriptType(
      html
        ? node.attrs
        : node.attrs.filter(
            ({ name, namespace }) => name === "type" && namespace === undefined,
          ),
    ),
  };
};

/**
 * The first base href in source order applies only to scripts after it in
 * the source. An unlocated script keeps the old document-wide reading.
 */
const baseHrefForScript = (
  firstBase:
    | { readonly href: string; readonly startOffset: number }
    | undefined,
  startOffset: number | null,
): string | null => {
  if (firstBase === undefined) return null;
  if (startOffset === null) return firstBase.href;
  return firstBase.startOffset < startOffset ? firstBase.href : null;
};

/**
 * Extract inert HTML script references, inline JavaScript bodies, and the
 * base href in effect at each script. A base tag applies only to scripts
 * that follow it in the source: the parser may move a base element into the
 * head, so document order cannot be trusted and source offsets order the
 * elements as the parser saw them. Only the first base href in source order
 * ever takes effect.
 */
export const htmlArtifactReferences = (
  text: string,
): {
  readonly scripts: readonly HtmlScriptReference[];
  /** The first inline bodies in document order, up to the location limit. */
  readonly inlineScripts: readonly HtmlInlineScript[];
  readonly inlineScriptCount: number;
} => {
  const pending: DefaultTreeAdapterTypes.Node[] = [
    parse(text, { sourceCodeLocationInfo: true }),
  ];
  const scripts: (HtmlScriptReference & {
    /** Start-tag offset in the source, or null when unlocated. */
    readonly startOffset: number | null;
  })[] = [];
  const inlineScripts: HtmlInlineScript[] = [];
  let inlineScriptCount = 0;
  const bases: { readonly href: string; readonly startOffset: number }[] = [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) continue;
    if (
      defaultTreeAdapter.isElementNode(node) &&
      (node.namespaceURI === "http://www.w3.org/1999/xhtml" ||
        node.namespaceURI === "http://www.w3.org/2000/svg")
    ) {
      if (
        node.namespaceURI === "http://www.w3.org/1999/xhtml" &&
        node.tagName === "base"
      ) {
        const href = node.attrs.find(({ name }) => name === "href");
        const startOffset = node.sourceCodeLocation?.startTag?.startOffset;
        if (href !== undefined && startOffset !== undefined)
          bases.push({ href: href.value, startOffset });
      }
      if (node.tagName === "script") {
        const { scriptType, source: src } = scriptAttributes(node);
        const location = node.sourceCodeLocation?.startTag;
        if (src !== undefined && src.value !== "" && location !== undefined) {
          scripts.push({
            scriptPath: src.value,
            scriptType,
            // Filled in below, once every base tag has been seen.
            baseHref: null,
            location: {
              start: sourcePoint(location.startLine, location.startCol),
              end: sourcePoint(location.endLine, location.endCol),
            },
            startOffset: location.startOffset ?? null,
          });
        }
        const inline = src === undefined ? inlineScriptBody(node) : undefined;
        if (inline !== undefined && scriptType !== null) {
          inlineScriptCount += 1;
          if (inlineScripts.length < HTML_INLINE_SCRIPT_LOCATION_LIMIT)
            inlineScripts.push({ scriptType, ...inline });
        }
      }
    }
    // Template content belongs to a separate inert document fragment. Only
    // traverse the actual document children, without recursion on deep input.
    if ("childNodes" in node) {
      for (const child of node.childNodes.toReversed()) pending.push(child);
    }
  }
  const firstBase = bases.toSorted((a, b) => a.startOffset - b.startOffset)[0];
  return {
    scripts: scripts.map(({ startOffset, ...script }) => ({
      ...script,
      baseHref: baseHrefForScript(firstBase, startOffset),
    })),
    inlineScripts,
    inlineScriptCount,
  };
};

/** Locate a script element's non-blank body; browsers ignore it when src is set. */
const inlineScriptBody = (
  node: DefaultTreeAdapterTypes.Element,
): Pick<HtmlInlineScript, "location" | "text"> | undefined => {
  const startTag = node.sourceCodeLocation?.startTag;
  if (startTag === undefined) return undefined;
  let blank = true;
  let text = "";
  let end: DefaultTreeAdapterTypes.TextNode["sourceCodeLocation"];
  for (const child of node.childNodes) {
    if (!defaultTreeAdapter.isTextNode(child)) continue;
    if (blank && /\S/u.test(child.value)) blank = false;
    text += child.value;
    end = child.sourceCodeLocation ?? end;
  }
  // An unclosed script's element range ends at its opening tag, so the body's
  // own text location bounds it.
  if (blank || end == null) return undefined;
  return {
    location: {
      start: sourcePoint(startTag.endLine, startTag.endCol),
      end: sourcePoint(end.endLine, end.endCol),
    },
    text,
  };
};

/** parse5 lines and UTF-16 columns are one-based; ranges use zero-based columns. */
const sourcePoint = (line: number, column: number): JavaScriptSourcePoint => ({
  line,
  column: column - 1,
});
