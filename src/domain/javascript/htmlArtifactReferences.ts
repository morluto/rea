import {
  Parser,
  defaultTreeAdapter,
  html as htmlSyntax,
  parse,
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  type TreeAdapter,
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

const { NS } = htmlSyntax;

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
  const html = node.namespaceURI === NS.HTML;
  const source = html
    ? node.attrs.find(({ name }) => name === "src")
    : (node.attrs.find(
        ({ name, namespace }) => name === "href" && namespace === undefined,
      ) ??
      node.attrs.find(
        ({ name, namespace }) => name === "href" && namespace === NS.XLINK,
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

const SHADOW_HOST_TAG_NAMES = new Set([
  "article",
  "aside",
  "blockquote",
  "body",
  "div",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "main",
  "nav",
  "p",
  "section",
  "span",
]);

const RESERVED_HYPHENATED_TAG_NAMES = new Set([
  "annotation-xml",
  "color-profile",
  "font-face",
  "font-face-format",
  "font-face-name",
  "font-face-src",
  "font-face-uri",
  "missing-glyph",
]);

const canHostShadowRoot = (node: DefaultTreeAdapterTypes.ParentNode): boolean =>
  defaultTreeAdapter.isElementNode(node) &&
  node.namespaceURI === NS.HTML &&
  (SHADOW_HOST_TAG_NAMES.has(node.tagName) ||
    (node.tagName.includes("-") &&
      !RESERVED_HYPHENATED_TAG_NAMES.has(node.tagName)));

const declaresShadowRoot = (
  element: DefaultTreeAdapterTypes.Element,
): boolean => {
  if (element.namespaceURI !== NS.HTML || element.tagName !== "template")
    return false;
  const mode = element.attrs.find(({ name }) => name === "shadowrootmode");
  return (
    mode !== undefined &&
    ["open", "closed"].includes(asciiLowercase(mode.value))
  );
};

const shadowRootTracking = () => {
  const hosts = new Set<DefaultTreeAdapterTypes.ParentNode>();
  const shadowRoots = new Set<DefaultTreeAdapterTypes.Node>();
  const treeAdapter: TreeAdapter<DefaultTreeAdapterMap> = {
    ...defaultTreeAdapter,
    onItemPush: (element) => {
      if (!declaresShadowRoot(element)) return;
      const host = element.parentNode;
      if (host === null || hosts.has(host) || !canHostShadowRoot(host)) return;
      hosts.add(host);
      shadowRoots.add(element);
    },
  };
  return { shadowRoots, treeAdapter };
};

interface TraversalFrame {
  readonly nodes: Iterator<DefaultTreeAdapterTypes.Node>;
  readonly inShadowTree: boolean;
}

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
}

export const htmlArtifactReferences = (
  text: string,
): HtmlArtifactReferences => {
  const { shadowRoots, treeAdapter } = shadowRootTracking();
  const steps = collectHtmlArtifactReferences(
    parse(text, { sourceCodeLocationInfo: true, treeAdapter }),
    shadowRoots,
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
  const { shadowRoots, treeAdapter } = shadowRootTracking();
  const parser = new Parser<DefaultTreeAdapterMap>({
    sourceCodeLocationInfo: true,
    treeAdapter,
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
  return yield* collectHtmlArtifactReferences(parser.document, shadowRoots);
}

function* collectHtmlArtifactReferences(
  document: DefaultTreeAdapterTypes.Document,
  shadowRoots: ReadonlySet<DefaultTreeAdapterTypes.Node>,
): Generator<void, HtmlArtifactReferences> {
  const pending: TraversalFrame[] = [
    { nodes: [document].values(), inShadowTree: false },
  ];
  const scripts: (Omit<HtmlScriptReference, "baseHref"> & {
    readonly startOffset: number;
  })[] = [];
  const inlineScripts: HtmlInlineScript[] = [];
  let inlineScriptCount = 0;
  const bases: LocatedBaseHref[] = [];
  let remainingBatch = HTML_TRAVERSAL_BATCH_SIZE;
  while (pending.length > 0) {
    if (--remainingBatch === 0) {
      yield;
      remainingBatch = HTML_TRAVERSAL_BATCH_SIZE;
    }
    const frame = pending.at(-1)!;
    const next = frame.nodes.next();
    if (next.done) {
      pending.pop();
      continue;
    }
    const node = next.value;
    if (
      defaultTreeAdapter.isElementNode(node) &&
      (node.namespaceURI === NS.HTML || node.namespaceURI === NS.SVG)
    ) {
      if (
        !frame.inShadowTree &&
        node.namespaceURI === NS.HTML &&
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
    if ("content" in node && shadowRoots.has(node))
      pending.push({
        nodes: node.content.childNodes.values(),
        inShadowTree: true,
      });
    else if ("childNodes" in node && node.childNodes.length > 0)
      pending.push({
        nodes: node.childNodes.values(),
        inShadowTree: frame.inShadowTree,
      });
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
