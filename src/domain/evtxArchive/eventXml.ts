import type { Element } from "@xmldom/xmldom";
import {
  declaredDocumentType,
  opensLikeXml,
  parseXmlDocumentWithinNodeLimit,
  xmlChildElements,
  xmlChildrenNamed,
  xmlFirstChildNamed,
  xmlTrimmedAttribute,
  xmlTrimmedDirectText,
} from "../xmlDocument.js";

export interface EvtxEventXml {
  readonly namespace: string | null;
  readonly channel: string | null;
  readonly provider_name: string | null;
  readonly provider_guid: string | null;
  readonly event_id: string | null;
  readonly version: string | null;
  readonly level: string | null;
  readonly task: string | null;
  readonly opcode: string | null;
  readonly keywords: string | null;
  readonly timestamp: string | null;
  readonly computer: string | null;
  readonly record_id: string | null;
  readonly activity_id: string | null;
  readonly related_activity_id: string | null;
  readonly process_id: string | null;
  readonly thread_id: string | null;
  readonly user_id: string | null;
  readonly user_data_element: string | null;
  readonly data: readonly {
    readonly name: string | null;
    readonly value: string | null;
  }[];
}

export type EvtxEventXmlProblem =
  | "not-utf8"
  | "binary-xml"
  | "empty"
  | "not-well-formed"
  | "element-depth-limit"
  | {
      readonly kind: "node-limit";
      readonly maximum: number;
      readonly required: number;
    }
  | "doctype-refused"
  | "missing-event-element"
  | "missing-system-element"
  | "repeated-system-element";

export type EvtxEventXmlResult =
  | { readonly ok: true; readonly value: EvtxEventXml }
  | { readonly ok: false; readonly problem: EvtxEventXmlProblem };

const BINXML_SIGNATURES = ["ElfChnk", "ElfCrsr", "ElfSoF\u0000", "ElfSl\u0000"];

const opensLikeBinaryXml = (bytes: Buffer): boolean => {
  if (bytes.length >= 4 && bytes[0] === 0x0f && bytes[1] === 0x01) return true;
  const opening = bytes.toString("latin1", 0, 8);
  return BINXML_SIGNATURES.some((signature) => opening.startsWith(signature));
};

const decodeText = (bytes: Buffer): string | null => {
  if (bytes.length === 0) return null;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return decodeUtf8(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return decodeUtf16(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return decodeUtf16Be(bytes.subarray(2));
  if (bytes[0] !== 0x00 && bytes[1] === 0x00) return decodeUtf16(bytes);
  if (bytes[0] === 0x00 && bytes[1] !== 0x00) return decodeUtf16Be(bytes);
  return decodeUtf8(bytes) ?? decodeUtf16(bytes);
};

const decode = (
  bytes: Buffer,
  encoding: "utf-8" | "utf-16le",
): string | null => {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

const decodeUtf8 = (bytes: Buffer): string | null => decode(bytes, "utf-8");

const decodeUtf16 = (bytes: Buffer): string | null => {
  if (bytes.length % 2 !== 0) return null;
  return decode(bytes, "utf-16le");
};

const decodeUtf16Be = (bytes: Buffer): string | null => {
  if (bytes.length % 2 !== 0) return null;
  const even = Buffer.from(bytes);
  even.swap16();
  return decode(even, "utf-16le");
};

const TRAILING_PADDING = new Set(["\u0000", " ", "\t", "\n", "\r"]);

const stripTrailingPadding = (source: string): string => {
  let end = source.length;
  while (end > 0 && TRAILING_PADDING.has(source[end - 1] as string)) end -= 1;
  return source.slice(0, end);
};

const stripBoundaryPadding = (source: string): string =>
  stripTrailingPadding(source).trimStart();

const PROLOG_TRIVIA = /^(?:\s|<!--[\s\S]*?-->)*/u;

const opensLikeXmlDocument = (source: string): boolean => {
  const opening = source.replace(PROLOG_TRIVIA, "");
  return opensLikeXml(opening) || opening.startsWith("<?");
};

const isText = (source: string): boolean =>
  [...source].some((character) => character.trim().length > 0);

const childText = (
  parent: Element | undefined,
  name: string,
): string | null => {
  if (parent === undefined) return null;
  const child = xmlFirstChildNamed(parent, name);
  return child === undefined ? null : xmlTrimmedDirectText(child);
};

const childAttribute = (
  parent: Element | undefined,
  name: string,
  attribute: string,
): string | null => {
  if (parent === undefined) return null;
  const child = xmlFirstChildNamed(parent, name);
  return child === undefined ? null : xmlTrimmedAttribute(child, attribute);
};

export const EVTX_EVENT_XML_MAX_NODES = 8_192;

export const readEvtxEventXml = (bytes: Buffer): EvtxEventXmlResult => {
  if (bytes.length === 0) return { ok: false, problem: "empty" };
  if (opensLikeBinaryXml(bytes)) return { ok: false, problem: "binary-xml" };
  const source = decodeText(bytes);
  if (source === null) return { ok: false, problem: "not-utf8" };
  if (!isText(source)) return { ok: false, problem: "empty" };
  const body = stripBoundaryPadding(source);
  const parsed = parseXmlDocumentWithinNodeLimit(body, {
    maximumNodes: EVTX_EVENT_XML_MAX_NODES,
    lineEndings: "normalize",
  });
  if (parsed.ok) {
    if (declaredDocumentType(parsed.value) !== undefined)
      return { ok: false, problem: "doctype-refused" };
  } else {
    const failure = parsed.error;
    if (failure.kind === "node-limit")
      return {
        ok: false,
        problem: {
          kind: "node-limit",
          maximum: failure.maximum,
          required: failure.required,
        },
      };
    if (failure.kind === "unsupported")
      return { ok: false, problem: "doctype-refused" };
    if (failure.kind === "limit")
      return { ok: false, problem: "element-depth-limit" };
    if (!opensLikeXmlDocument(body))
      return { ok: false, problem: "binary-xml" };
    return { ok: false, problem: "not-well-formed" };
  }
  const document = parsed.value;
  const root = document.documentElement;
  if (root === null || root.localName !== "Event")
    return { ok: false, problem: "missing-event-element" };
  const systems = [...xmlChildrenNamed(root, "System")];
  if (systems.length === 0)
    return { ok: false, problem: "missing-system-element" };
  if (systems.length > 1)
    return { ok: false, problem: "repeated-system-element" };
  const system = systems[0]!;
  const execution = xmlFirstChildNamed(system, "Execution");
  const correlation = xmlFirstChildNamed(system, "Correlation");
  const security = xmlFirstChildNamed(system, "Security");
  const data = xmlFirstChildNamed(root, "EventData");
  const userData = xmlFirstChildNamed(root, "UserData");
  return {
    ok: true,
    value: {
      namespace: root.namespaceURI,
      channel: childText(system, "Channel"),
      provider_name: childAttribute(system, "Provider", "Name"),
      provider_guid: childAttribute(system, "Provider", "Guid"),
      event_id: childText(system, "EventID"),
      version: childText(system, "Version"),
      level: childText(system, "Level"),
      task: childText(system, "Task"),
      opcode: childText(system, "Opcode"),
      keywords: childText(system, "Keywords"),
      timestamp: childAttribute(system, "TimeCreated", "SystemTime"),
      computer: childText(system, "Computer"),
      record_id: childText(system, "EventRecordID"),
      activity_id:
        correlation === undefined
          ? null
          : xmlTrimmedAttribute(correlation, "ActivityID"),
      related_activity_id:
        correlation === undefined
          ? null
          : xmlTrimmedAttribute(correlation, "RelatedActivityID"),
      process_id:
        execution === undefined
          ? null
          : xmlTrimmedAttribute(execution, "ProcessID"),
      thread_id:
        execution === undefined
          ? null
          : xmlTrimmedAttribute(execution, "ThreadID"),
      user_id:
        security === undefined ? null : xmlTrimmedAttribute(security, "UserID"),
      user_data_element:
        userData === undefined
          ? null
          : (xmlChildElements(userData)[0]?.localName ?? null),
      data:
        data === undefined
          ? []
          : [...xmlChildrenNamed(data, "Data")].map((entry) => ({
              name: xmlTrimmedAttribute(entry, "Name", { trim: false }),
              value: xmlTrimmedDirectText(entry, { trim: false }),
            })),
    },
  };
};
