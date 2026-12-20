const BINARY_PLIST_PREFIX = [0x62, 0x70, 0x6c, 0x69, 0x73, 0x74];
export const BINARY_PLIST_HEADER_BYTES = 8;
const NIB_ARCHIVE_MAGIC = [
  0x4e, 0x49, 0x42, 0x41, 0x72, 0x63, 0x68, 0x69, 0x76, 0x65,
];

export const MAX_XML_PLIST_PROBE_BYTES = 1024 * 1024;

export const hasBinaryPlistHeaderPrefix = (bytes: Uint8Array): boolean =>
  BINARY_PLIST_PREFIX.every((byte, index) => bytes[index] === byte) &&
  (bytes.length < 7 || bytes[6] === 0x30) &&
  (bytes.length < BINARY_PLIST_HEADER_BYTES ||
    bytes[7] === 0x30 ||
    bytes[7] === 0x31);

export const endsInsideBinaryPlistMagic = (
  bytes: Uint8Array,
  fileSize: number,
): boolean =>
  bytes.length > 0 &&
  bytes.length === fileSize &&
  bytes.length < BINARY_PLIST_PREFIX.length &&
  BINARY_PLIST_PREFIX.every(
    (byte, index) => index >= bytes.length || bytes[index] === byte,
  );

export const hasBinaryPlistSignature = (bytes: Uint8Array): boolean =>
  bytes.length >= BINARY_PLIST_HEADER_BYTES &&
  hasBinaryPlistHeaderPrefix(bytes);

export type XmlPlistProbeState = "pending" | "matched" | "rejected";

export const createXmlPlistSignatureProbe = (): {
  write(bytes: Uint8Array): XmlPlistProbeState;
  readonly state: XmlPlistProbeState;
} => {
  let state: XmlPlistProbeState = "pending";
  let preview: TextDecoder | undefined;
  let validator: TextDecoder | undefined;
  let utf16 = false;
  let bomBytes = 0;
  let fedBytes = 0;
  let decodedBytes = 0;
  let preamble: Uint8Array = new Uint8Array();
  const scanner = createXmlPlistPrologScanner();
  const encodedLength = (text: string): number =>
    utf16 ? text.length * 2 : new TextEncoder().encode(text).length;
  return {
    get state() {
      return state;
    },
    write(bytes) {
      if (state !== "pending" || bytes.length === 0) return state;
      let selected = bytes.subarray(
        0,
        MAX_XML_PLIST_PROBE_BYTES - fedBytes - preamble.length,
      );
      if (preview === undefined) {
        if (preamble.length !== 0 || selected.length < 4) {
          const joined = new Uint8Array(preamble.length + selected.length);
          joined.set(preamble);
          joined.set(selected, preamble.length);
          selected = joined;
          if (selected.length < 4) {
            preamble = selected;
            return state;
          }
          preamble = new Uint8Array();
        }
        const little = selected[0] === 0xff && selected[1] === 0xfe;
        const big = selected[0] === 0xfe && selected[1] === 0xff;
        utf16 = little || big;
        bomBytes = utf16
          ? 2
          : selected[0] === 0xef && selected[1] === 0xbb && selected[2] === 0xbf
            ? 3
            : 0;
        const encoding = little ? "utf-16le" : big ? "utf-16be" : "utf-8";
        preview = new TextDecoder(encoding);
        validator = new TextDecoder(encoding, { fatal: true });
      }
      const text = preview.decode(selected, { stream: true });
      const result = scanner(text);
      if (result.state === "rejected") return (state = "rejected");
      const through =
        result.state === "matched"
          ? bomBytes +
            decodedBytes +
            encodedLength(text.slice(0, result.consumed)) -
            fedBytes
          : selected.length;
      try {
        validator!.decode(selected.subarray(0, through), { stream: true });
        state = result.state;
      } catch {
        state = "rejected";
      }
      decodedBytes += encodedLength(text);
      fedBytes += selected.length;
      if (fedBytes === MAX_XML_PLIST_PROBE_BYTES && state === "pending")
        state = "rejected";
      return state;
    },
  };
};

const createXmlPlistPrologScanner = (): ((chunk: string) => {
  state: XmlPlistProbeState;
  consumed: number;
}) => {
  let text = "";
  let pending: "?>" | "-->" | undefined;
  let doctypeName = false;
  return (chunk) => {
    text += chunk;
    let cursor = 0;
    const result = (state: XmlPlistProbeState, through = cursor) => ({
      state,
      consumed: chunk.length - (text.length - through),
    });
    const pendingFrom = (start = cursor) => {
      text = text.slice(start);
      return result("pending");
    };
    while (true) {
      if (pending !== undefined) {
        const end = text.indexOf(pending, cursor);
        if (end < 0)
          return pendingFrom(
            Math.max(cursor, text.length - pending.length + 1),
          );
        cursor = end + pending.length;
        pending = undefined;
      }
      while (cursor < text.length && isXmlWhitespace(text[cursor]!)) cursor++;
      if (cursor === text.length) return pendingFrom();
      if (!doctypeName) {
        for (const [token, terminator] of [
          ["<!--", "-->"],
          ["<?", "?>"],
        ] as const) {
          const match = tokenAt(text, cursor, token);
          if (match === "partial") return pendingFrom();
          if (match === "match") {
            pending = terminator;
            cursor += token.length;
            break;
          }
        }
        if (pending !== undefined) continue;
        const doctype = tokenAt(text, cursor, "<!DOCTYPE", true);
        if (doctype === "partial") return pendingFrom();
        if (doctype === "match") {
          if (!isXmlWhitespace(text[cursor + 9]!)) return result("rejected");
          cursor += 10;
          doctypeName = true;
          continue;
        }
      }
      const name = doctypeName ? "plist" : "<plist";
      const afterName = cursor + name.length;
      const token = tokenAt(text, cursor, name, true);
      if (token === "partial") return pendingFrom();
      const delimiter = text[afterName];
      return result(
        token === "match" &&
          delimiter !== undefined &&
          (delimiter === ">" ||
            delimiter === (doctypeName ? "[" : "/") ||
            isXmlWhitespace(delimiter))
          ? "matched"
          : "rejected",
        afterName + 1,
      );
    }
  };
};

type TokenMatch = "match" | "partial" | "none";
const tokenAt = (
  text: string,
  offset: number,
  token: string,
  needsDelimiter = false,
): TokenMatch => {
  const available = text.slice(offset, offset + token.length);
  if (available !== token)
    return token.startsWith(available) ? "partial" : "none";
  return needsDelimiter && offset + token.length === text.length
    ? "partial"
    : "match";
};
const isXmlWhitespace = (character: string): boolean =>
  character === " " ||
  character === "\t" ||
  character === "\r" ||
  character === "\n";

export const hasNibArchiveSignature = (bytes: Uint8Array): boolean =>
  NIB_ARCHIVE_MAGIC.every((byte, index) => bytes[index] === byte);

export const hasNibArchiveMagicPrefix = (bytes: Uint8Array): boolean =>
  bytes.length > 0 &&
  NIB_ARCHIVE_MAGIC.every(
    (byte, index) => index >= bytes.length || bytes[index] === byte,
  );
