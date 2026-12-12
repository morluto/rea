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

/**
 * The fields an embedded event XML states, for one record. A field the
 * document omits is null rather than inferred from the record header: the
 * header's `SystemTime` need not equal the event's `TimeCreated`, and a
 * missing `EventID` is not the record number.
 *
 * Numeric fields keep the document's decimal text. EVTX providers have been
 * known to emit text there, and a value that is not an unsigned decimal
 * integer is still what the log says; callers compare it as text.
 */
export interface EvtxEventXml {
  /** Namespace URI of the `Event` element, null when the document has none. */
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
  /** `Security/@UserID`: the account the event ran as, as the document writes it. */
  readonly user_id: string | null;
  /** `UserData` child element's local name, null when the event has none. */
  readonly user_data_element: string | null;
  /** `EventData` values, keyed by their `Name` attribute where one is set. */
  readonly data: readonly {
    readonly name: string | null;
    readonly value: string | null;
  }[];
}

/**
 * Why a record's embedded XML was not decoded, reported per record.
 *
 * `binary-xml` is distinct from `not-utf8`: an ordinary Windows record carries
 * a BinXML token stream, which is neither text nor malformed UTF-8, so its
 * document is unsupported rather than damaged. `node-limit` is the projected
 * node ceiling that stopped the read; it carries the ceiling and the measured
 * count so the caller learns the effective limit that refused the record.
 */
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

/** The BinXML chunk signatures: `ElfChnk` at 0, `ElfCrsr`/`ElfSoF`/`ElfSl` after the chunk. */
const BINXML_SIGNATURES = ["ElfChnk", "ElfCrsr", "ElfSoF\u0000", "ElfSl\u0000"];

/**
 * Whether a record's payload is a BinXML token stream rather than serialized
 * XML. A Windows record's payload begins with the `0x0f 0x01 0x01 0x00` token
 * set (fragment header, template instance, substitution array); some producers
 * prepend the record's own chunk signature. The check runs on the raw bytes
 * before decoding, because a token stream can decode as text under a lenient
 * encoding and then fail the XML syntax check as if it were damaged.
 */
const opensLikeBinaryXml = (bytes: Buffer): boolean => {
  if (bytes.length >= 4 && bytes[0] === 0x0f && bytes[1] === 0x01) return true;
  const opening = bytes.toString("latin1", 0, 8);
  return BINXML_SIGNATURES.some((signature) => opening.startsWith(signature));
};

/**
 * EVTX stores each record's XML as UTF-16LE without a BOM, but records
 * written by other producers carry UTF-8 or ASCII. A leading NUL at every
 * other byte identifies UTF-16; otherwise UTF-8 is tried first.
 */
const decodeText = (bytes: Buffer): string | null => {
  if (bytes.length === 0) return null;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return decodeUtf8(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return decodeUtf16(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return decodeUtf16Be(bytes.subarray(2));
  // Text in ASCII range gives a NUL at every odd (UTF-16LE) or even
  // (UTF-16BE) offset; an XML document always begins with '<' or whitespace.
  if (bytes[0] !== 0x00 && bytes[1] === 0x00) return decodeUtf16(bytes);
  if (bytes[0] === 0x00 && bytes[1] !== 0x00) return decodeUtf16Be(bytes);
  return decodeUtf8(bytes) ?? decodeUtf16(bytes);
};

/** `fatal` decoding distinguishes unreadable bytes from a document that merely contains U+FFFD. */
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
  // A UTF-16 code unit is two bytes: an odd final byte is damage, not padding,
  // and decoding without it would report a truncated document as read.
  if (bytes.length % 2 !== 0) return null;
  return decode(bytes, "utf-16le");
};

const decodeUtf16Be = (bytes: Buffer): string | null => {
  if (bytes.length % 2 !== 0) return null;
  const even = Buffer.from(bytes);
  even.swap16();
  return decode(even, "utf-16le");
};

/**
 * Trailing NUL padding and whitespace a writer may leave after the document.
 * A backward scan keeps this linear: `/\u0000+\s*$/u` backtracks on a long NUL
 * run that ends in a non-whitespace character, blocking parsing for seconds.
 */
const TRAILING_PADDING = new Set(["\u0000", " ", "\t", "\n", "\r"]);

const stripTrailingPadding = (source: string): string => {
  let end = source.length;
  while (end > 0 && TRAILING_PADDING.has(source[end - 1] as string)) end -= 1;
  return source.slice(0, end);
};

/**
 * The writer's trailing NUL padding and whitespace, which XML forbids and the
 * parser would otherwise reject. The declaration is left in place so that the
 * shared boundary validates its syntax: removing it would let a malformed
 * declaration such as `<?xml nonsense?>` pass as a readable event.
 */
const stripBoundaryPadding = (source: string): string =>
  stripTrailingPadding(source).trimStart();

/**
 * The prolog trivia XML allows before the root element: blank lines and
 * comments. Skipped only to recognise that a damaged payload is a document,
 * never to find what it declared.
 */
const PROLOG_TRIVIA = /^(?:\s|<!--[\s\S]*?-->)*/u;

/**
 * Whether a payload that failed to parse opens like a document. A comment or
 * blank line before `<Event>` is legal, so such a payload is a damaged
 * document rather than a token stream; an instruction that did not resolve to
 * an element (`<?pi?>`) still marks one. A character reference at the opening
 * (`&#x3c;Event>`) needs the parse to see the element and is left to it.
 */
const opensLikeXmlDocument = (source: string): boolean => {
  const opening = source.replace(PROLOG_TRIVIA, "");
  return opensLikeXml(opening) || opening.startsWith("<?");
};

/** Decoding produced no text at all, as distinct from text that is not a document. */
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

/**
 * XML nodes one record may project. A record's embedded XML is event data, so
 * a writer can list thousands of `Data` elements in one `EventData`; the
 * element-depth ceiling bounds nesting, not width, and `max_records` counts
 * records. Ceiling the nodes charges that projected `data` array before it is
 * allocated.
 */
export const EVTX_EVENT_XML_MAX_NODES = 8_192;

/**
 * Reads one record's embedded XML. A record whose XML is empty, not text,
 * ill-formed or not an `Event` document yields the problem instead of a
 * half-filled shape, so the caller can attach it to that record and keep the
 * neighbouring records.
 */
export const readEvtxEventXml = (bytes: Buffer): EvtxEventXmlResult => {
  if (bytes.length === 0) return { ok: false, problem: "empty" };
  if (opensLikeBinaryXml(bytes)) return { ok: false, problem: "binary-xml" };
  const source = decodeText(bytes);
  if (source === null) return { ok: false, problem: "not-utf8" };
  if (!isText(source)) return { ok: false, problem: "empty" };
  const body = stripBoundaryPadding(source);
  // Count nodes while streaming so a wide `EventData` cannot build an
  // unbounded `data` array. The syntax check still honours the most permissive
  // DOCTYPE policy, so a present DOCTYPE is reported as refused below rather
  // than as ill-formed XML.
  const parsed = parseXmlDocumentWithinNodeLimit(body, {
    maximumNodes: EVTX_EVENT_XML_MAX_NODES,
    lineEndings: "normalize",
  });
  if (parsed.ok) {
    if (declaredDocumentType(parsed.value) !== undefined)
      return { ok: false, problem: "doctype-refused" };
  } else {
    // A ceiling or DOCTYPE refusal is a fact the parse established about a
    // document, not a syntax failure, so the opening check below must not
    // replace it: a document that opens after a comment, or that carries a
    // DOCTYPE, is still a document.
    const failure = parsed.error;
    if (failure.kind === "node-limit")
      return {
        ok: false,
        problem: {
          kind: "node-limit",
          maximum: failure.maximum,
          // The parse stops at the first node past the ceiling, so this is the
          // lowest count the document is known to hold.
          required: failure.required,
        },
      };
    if (failure.kind === "unsupported")
      return { ok: false, problem: "doctype-refused" };
    if (failure.kind === "limit")
      return { ok: false, problem: "element-depth-limit" };
    // What remains is a syntax failure. A payload with a document to parse —
    // one that opens like XML after its prolog trivia — is a damaged document;
    // one that does not is a BinXML token stream whose bytes happened to be
    // valid text, and is reported as unsupported rather than ill-formed.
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
              // Preserve the source `Name` and value verbatim: surrounding
              // whitespace in a command line or a path is part of the fact.
              name: xmlTrimmedAttribute(entry, "Name", { trim: false }),
              value: xmlTrimmedDirectText(entry, { trim: false }),
            })),
    },
  };
};
