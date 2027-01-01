import {
  Parser,
  defaultTreeAdapter,
  parse,
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
} from "parse5";

import { htmlUrlText } from "../artifactPathSyntax.js";
import { removeTransportCredentials } from "../browserObservation.js";
import { stripRecordedTransportUrlUserInfo } from "../recordedTransportUrl.js";
import type {
  JavaScriptSourcePoint,
  JavaScriptSourceRange,
} from "./javascriptStaticAnalysisTypes.js";

interface HtmlScriptReference {
  readonly scriptPath: string;
  readonly scriptType: HtmlInlineScript["scriptType"] | null;
  readonly baseHref: string | null;
  readonly location: JavaScriptSourceRange;
}

export interface HtmlInlineScript {
  readonly scriptType: "classic" | "module";
  readonly location: JavaScriptSourceRange;
  readonly text: string;
}

export const HTML_INLINE_SCRIPT_LOCATION_LIMIT = 100;
export const HTML_EVENT_HANDLER_LOCATION_LIMIT = 100;

export interface HtmlEventHandler {
  readonly attributeName: string;
  readonly location: JavaScriptSourceRange;
}

const HTML_EVENT_HANDLER_ATTRIBUTES = new Set([
  "onabort",
  "onafterprint",
  "onanimationcancel",
  "onanimationend",
  "onanimationiteration",
  "onanimationstart",
  "onauxclick",
  "onbeforeinput",
  "onbeforematch",
  "onbeforeprint",
  "onbeforetoggle",
  "onbeforeunload",
  "onbegin",
  "onblur",
  "oncancel",
  "oncanplay",
  "oncanplaythrough",
  "onchange",
  "onclick",
  "onclose",
  "oncommand",
  "oncontextlost",
  "oncontextmenu",
  "oncontextrestored",
  "oncopy",
  "oncuechange",
  "oncut",
  "ondblclick",
  "ondrag",
  "ondragend",
  "ondragenter",
  "ondragleave",
  "ondragover",
  "ondragstart",
  "ondrop",
  "ondurationchange",
  "onemptied",
  "onend",
  "onended",
  "onerror",
  "onfocus",
  "onfocusin",
  "onfocusout",
  "onformdata",
  "ongamepadconnected",
  "ongamepaddisconnected",
  "ongotpointercapture",
  "onhashchange",
  "oninput",
  "oninvalid",
  "onkeydown",
  "onkeypress",
  "onkeyup",
  "onlanguagechange",
  "onload",
  "onloadeddata",
  "onloadedmetadata",
  "onloadstart",
  "onlostpointercapture",
  "onmessage",
  "onmessageerror",
  "onmousedown",
  "onmouseenter",
  "onmouseleave",
  "onmousemove",
  "onmouseout",
  "onmouseover",
  "onmouseup",
  "onoffline",
  "ononline",
  "onpagehide",
  "onpagereveal",
  "onpageshow",
  "onpageswap",
  "onpaste",
  "onpause",
  "onplay",
  "onplaying",
  "onpointercancel",
  "onpointerdown",
  "onpointerenter",
  "onpointerleave",
  "onpointermove",
  "onpointerout",
  "onpointerover",
  "onpointerrawupdate",
  "onpointerup",
  "onpopstate",
  "onprogress",
  "onratechange",
  "onrejectionhandled",
  "onrepeat",
  "onreset",
  "onresize",
  "onscroll",
  "onscrollend",
  "onsecuritypolicyviolation",
  "onseeked",
  "onseeking",
  "onselect",
  "onselectionchange",
  "onselectstart",
  "onslotchange",
  "onstalled",
  "onstorage",
  "onsubmit",
  "onsuspend",
  "ontimeupdate",
  "ontoggle",
  "ontransitioncancel",
  "ontransitionend",
  "ontransitionrun",
  "ontransitionstart",
  "onunhandledrejection",
  "onunload",
  "onvolumechange",
  "onwaiting",
  "onwebkitanimationend",
  "onwebkitanimationiteration",
  "onwebkitanimationstart",
  "onwebkittransitionend",
  "onwheel",
]);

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

const withoutUserinfo = (url: string): string =>
  stripRecordedTransportUrlUserInfo(url) ??
  removeTransportCredentials(htmlUrlText(url));

const asciiLowercase = (value: string): string =>
  value.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());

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

interface LocatedBaseHref {
  readonly href: string;
  readonly startOffset: number;
}

const baseHrefForScript = (
  bases: readonly LocatedBaseHref[],
  scriptOffset: number,
): string | null => {
  let low = 0;
  let high = bases.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (bases[middle]!.startOffset < scriptOffset) high = middle;
    else low = middle + 1;
  }
  return bases[low]?.href ?? null;
};

interface HtmlArtifactReferences {
  readonly scripts: readonly HtmlScriptReference[];
  readonly inlineScripts: readonly HtmlInlineScript[];
  readonly inlineScriptCount: number;
  readonly eventHandlers: readonly HtmlEventHandler[];
  readonly eventHandlerCount: number;
}

export const htmlArtifactReferences = (
  text: string,
): HtmlArtifactReferences => {
  const steps = collectHtmlArtifactReferences(
    parse(text, { sourceCodeLocationInfo: true }),
  );
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};

const HTML_PARSE_CHUNK_SIZE = 16 * 1024;
const HTML_TRAVERSAL_BATCH_SIZE = 256;

export function* htmlArtifactReferenceSteps(
  text: string,
): Generator<void, HtmlArtifactReferences> {
  const parser = new Parser<DefaultTreeAdapterMap>({
    sourceCodeLocationInfo: true,
  });
  for (let offset = 0; offset < text.length; offset += HTML_PARSE_CHUNK_SIZE) {
    parser.tokenizer.write(
      text.slice(offset, offset + HTML_PARSE_CHUNK_SIZE),
      false,
    );
    yield;
  }
  parser.tokenizer.write("", true);
  yield;
  return yield* collectHtmlArtifactReferences(parser.document);
}

function* collectHtmlArtifactReferences(
  document: DefaultTreeAdapterTypes.Document,
): Generator<void, HtmlArtifactReferences> {
  const pending: Iterator<DefaultTreeAdapterTypes.Node>[] = [
    [document].values(),
  ];
  const scripts: (Omit<HtmlScriptReference, "baseHref"> & {
    readonly startOffset: number;
  })[] = [];
  const inlineScripts: HtmlInlineScript[] = [];
  let inlineScriptCount = 0;
  const eventHandlers: HtmlEventHandler[] = [];
  let eventHandlerCount = 0;
  const bases: LocatedBaseHref[] = [];
  let remainingBatch = HTML_TRAVERSAL_BATCH_SIZE;
  while (pending.length > 0) {
    if (--remainingBatch === 0) {
      yield;
      remainingBatch = HTML_TRAVERSAL_BATCH_SIZE;
    }
    const next = pending.at(-1)!.next();
    if (next.done) {
      pending.pop();
      continue;
    }
    const node = next.value;
    if (
      defaultTreeAdapter.isElementNode(node) &&
      (node.namespaceURI === "http://www.w3.org/1999/xhtml" ||
        node.namespaceURI === "http://www.w3.org/2000/svg")
    ) {
      for (const attribute of node.attrs) {
        if (
          attribute.namespace !== undefined ||
          !HTML_EVENT_HANDLER_ATTRIBUTES.has(attribute.name) ||
          !/\S/u.test(attribute.value)
        )
          continue;
        const location = node.sourceCodeLocation?.attrs?.[attribute.name];
        if (location === undefined) continue;
        eventHandlerCount += 1;
        if (eventHandlers.length < HTML_EVENT_HANDLER_LOCATION_LIMIT)
          eventHandlers.push({
            attributeName: attribute.name,
            location: {
              start: sourcePoint(location.startLine, location.startCol),
              end: sourcePoint(location.endLine, location.endCol),
            },
          });
        if (eventHandlerCount % HTML_TRAVERSAL_BATCH_SIZE === 0) yield;
      }
      if (
        node.namespaceURI === "http://www.w3.org/1999/xhtml" &&
        node.tagName === "base"
      ) {
        const href = node.attrs.find(({ name }) => name === "href");
        const startOffset = node.sourceCodeLocation?.startTag?.startOffset;
        const earliest = bases.at(-1);
        if (
          href !== undefined &&
          startOffset !== undefined &&
          (earliest === undefined || startOffset < earliest.startOffset)
        )
          bases.push({ href: withoutUserinfo(href.value), startOffset });
      }
      if (node.tagName === "script") {
        const { scriptType, source: src } = scriptAttributes(node);
        const location = node.sourceCodeLocation?.startTag;
        if (src !== undefined && src.value !== "" && location !== undefined) {
          scripts.push({
            scriptPath: withoutUserinfo(src.value),
            scriptType,
            location: {
              start: sourcePoint(location.startLine, location.startCol),
              end: sourcePoint(location.endLine, location.endCol),
            },
            startOffset: location.startOffset,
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
    if ("childNodes" in node && node.childNodes.length > 0)
      pending.push(node.childNodes.values());
  }
  const resolvedScripts: HtmlScriptReference[] = [];
  for (const { startOffset, ...script } of scripts) {
    if (--remainingBatch === 0) {
      yield;
      remainingBatch = HTML_TRAVERSAL_BATCH_SIZE;
    }
    resolvedScripts.push({
      ...script,
      baseHref: baseHrefForScript(bases, startOffset),
    });
  }
  return {
    scripts: resolvedScripts,
    inlineScripts,
    inlineScriptCount,
    eventHandlers,
    eventHandlerCount,
  };
}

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
  if (blank || end == null) return undefined;
  return {
    location: {
      start: sourcePoint(startTag.endLine, startTag.endCol),
      end: sourcePoint(end.endLine, end.endCol),
    },
    text,
  };
};

const sourcePoint = (line: number, column: number): JavaScriptSourcePoint => ({
  line,
  column: column - 1,
});
