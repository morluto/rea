import type { JsonValue } from "../jsonValue.js";
import {
  gunzip,
  gzipDeterministic,
  hasExtraField,
  isGzip,
} from "./gzipDocument.js";
import {
  identityLeftIn,
  identitySpellings,
  scrubHostIdentity,
  type HostIdentity,
} from "./hostIdentity.js";
import {
  detectStateFormat,
  isTextualFormat,
  textSyntaxFormat,
} from "./stateFormats.js";
import { decodeStateUtf16 } from "./stateTextEncoding.js";
import { decodeStrictUtf8 } from "../strictUtf8.js";
import { isRecord } from "../../kernel/isRecord.js";

export interface SeedScrub {
  readonly bytes: Buffer | undefined;
  readonly holdsIdentity: boolean;
  readonly recompressed?: true;
}

const MAX_SCRUBBED_BYTES = 256 * 1024 * 1024;

interface TextScrub {
  readonly text: string;
  readonly decoded: string;
}

const JSON_SPACE = new Set([" ", "\t", "\n", "\r"]);

const stringEnd = (text: string, start: number): number => {
  const mark = text[start] ?? "";
  for (let quote = text.indexOf(mark, start + 1); quote !== -1;) {
    let slashes = 0;
    while (text[quote - 1 - slashes] === "\\") slashes += 1;
    if (slashes % 2 === 0) return quote + 1;
    quote = text.indexOf(mark, quote + 1);
  }
  return -1;
};

const isMemberName = (text: string, end: number): boolean => {
  let next = end;
  while (JSON_SPACE.has(text[next] ?? "")) next += 1;
  return text[next] === ":";
};

const scrubJson = (text: string, identity: HostIdentity): TextScrub => {
  const parts: string[] = [];
  const strings: string[] = [];
  let copied = 0;
  for (let start = text.indexOf('"'); start !== -1;) {
    const end = stringEnd(text, start);
    if (end === -1) break;
    const value = JSON.parse(text.slice(start, end)) as string;
    const clean = isMemberName(text, end)
      ? value
      : scrubHostIdentity(value, identity);
    strings.push(clean);
    if (clean !== value) {
      parts.push(text.slice(copied, start), JSON.stringify(clean));
      copied = end;
    }
    start = text.indexOf('"', end);
  }
  parts.push(text.slice(copied));
  const scrubbed = parts.join("");
  return { text: scrubbed, decoded: [scrubbed, ...strings].join("\n") };
};

const XML_MARKUP =
  /<!--([\s\S]*?)-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<[^>"']*(?:(?:"[^"]*"|'[^']*')[^>"']*)*>/gu;
const XML_VALUE = /"([^"]*)"|'([^']*)'/gu;
const XML_REFERENCE =
  /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(lt|gt|amp|quot|apos));/gu;
const XML_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

const referenced = (whole: string, point: number): string =>
  point <= 0x10ffff ? String.fromCodePoint(point) : whole;

const decodeXml = (text: string, quote?: string): string => {
  const normalized =
    quote !== undefined
      ? text.replace(/\r\n|[\r\n\t]/gu, " ")
      : text.replace(/\r\n|\r/gu, "\n");
  return normalized.replace(
    XML_REFERENCE,
    (whole, hex?: string, decimal?: string, name?: string) =>
      hex !== undefined
        ? referenced(whole, Number.parseInt(hex, 16))
        : decimal !== undefined
          ? referenced(whole, Number(decimal))
          : (XML_ENTITIES[name ?? ""] ?? whole),
  );
};

const encodeXml = (text: string, quote: string | undefined): string =>
  text.replace(/[&<>\r\t\n"']/gu, (character) => {
    if (character === "&") return "&amp;";
    if (character === "<") return "&lt;";
    if (character === ">") return "&gt;";
    if (character === "\r") return "&#13;";
    if (quote === undefined || (character !== quote && character.trim() !== ""))
      return character;
    return `&#${String(character.codePointAt(0))};`;
  });

const scrubXml = (text: string, identity: HostIdentity): TextScrub => {
  const data = (raw: string, quote?: string) => {
    const value = decodeXml(raw, quote);
    const clean = scrubHostIdentity(value, identity);
    return clean === value ? raw : encodeXml(clean, quote);
  };
  const parts: string[] = [];
  let copied = 0;
  const replace = (start: number, raw: string, clean: string) => {
    if (clean === raw) return;
    parts.push(text.slice(copied, start), clean);
    copied = start + raw.length;
  };
  let end = 0;
  for (const match of text.matchAll(XML_MARKUP)) {
    const [markup, comment, cdata] = match;
    const characters = text.slice(end, match.index);
    replace(end, characters, data(characters));
    end = match.index + markup.length;
    if (comment !== undefined)
      replace(
        match.index,
        markup,
        `<!--${scrubHostIdentity(comment, identity)}-->`,
      );
    else if (cdata !== undefined)
      replace(
        match.index,
        markup,
        `<![CDATA[${scrubHostIdentity(cdata, identity)}]]>`,
      );
    else if (!markup.startsWith("<?"))
      replace(
        match.index,
        markup,
        markup.replace(XML_VALUE, (_value, double?: string, single?: string) =>
          double === undefined
            ? `'${data(single ?? "", "'")}'`
            : `"${data(double, '"')}"`,
        ),
      );
  }
  const rest = text.slice(end);
  replace(end, rest, data(rest));
  parts.push(text.slice(copied));
  const scrubbed = parts.join("");
  return { text: scrubbed, decoded: decodeXml(scrubbed) };
};

const GVARIANT_ESCAPES: Readonly<Record<string, string>> = {
  a: "\u0007",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\n": "",
};
const GVARIANT_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([\s\S]))/gu;
const GVARIANT_PATH_OR_SIGNATURE =
  /\b(?:objectpath|signature)\b|@[a-z(){}]*[og]/u;

const isCharacter = (point: number): boolean =>
  point > 0 && point <= 0x10ffff && (point < 0xd800 || point >= 0xe000);

const decodeGVariant = (body: string): string | undefined => {
  let refused = body.includes("\0");
  const value = body.replace(
    GVARIANT_ESCAPE,
    (_escape, short?: string, long?: string, other?: string) => {
      if (other !== undefined) {
        refused ||= other === "u" || other === "U";
        return GVARIANT_ESCAPES[other] ?? other;
      }
      const point = Number.parseInt(short ?? long ?? "0", 16);
      if (isCharacter(point)) return String.fromCodePoint(point);
      refused = true;
      return "";
    },
  );
  return refused ? undefined : value;
};

const encodeGVariant = (value: string, quote: string): string =>
  `${quote}${value.replace(/[\\'"\p{Cc}]/gu, (character) => {
    if (character === "\\" || character === quote) return `\\${character}`;
    if (character === "'" || character === '"') return character;
    return `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`;
  })}${quote}`;

const isBytestring = (text: string, start: number): boolean =>
  text[start - 1] === "b" && !/[A-Za-z0-9]/u.test(text[start - 2] ?? "");

const scrubGVariant = (
  text: string,
  identity: HostIdentity,
): TextScrub | undefined => {
  const parts: string[] = [];
  const strings: string[] = [];
  const quotes = /['"]/gu;
  let outside = "";
  let last = 0;
  let copied = 0;
  for (
    let match = quotes.exec(text);
    match !== null;
    match = quotes.exec(text)
  ) {
    const start = match.index;
    const end = stringEnd(text, start);
    if (end === -1) return undefined;
    outside += ` ${text.slice(last, start)}`;
    last = end;
    quotes.lastIndex = end;
    if (isBytestring(text, start)) continue;
    const value = decodeGVariant(text.slice(start + 1, end - 1));
    if (value === undefined) return undefined;
    const clean = isMemberName(text, end)
      ? value
      : scrubHostIdentity(value, identity);
    strings.push(clean);
    if (clean !== value) {
      parts.push(text.slice(copied, start), encodeGVariant(clean, match[0]));
      copied = end;
    }
  }
  if (GVARIANT_PATH_OR_SIGNATURE.test(`${outside} ${text.slice(last)}`))
    return undefined;
  parts.push(text.slice(copied));
  const scrubbed = parts.join("");
  return { text: scrubbed, decoded: [scrubbed, ...strings].join("\n") };
};

export const scrubDconf = (
  groups: Readonly<Record<string, JsonValue>>,
  identity: HostIdentity,
): { readonly text: string; readonly holdsIdentity: boolean } => {
  const lines: string[] = [];
  const decoded: string[] = [];
  for (const [group, keys] of Object.entries(groups)) {
    if (!isRecord(keys)) continue;
    lines.push(`[${group}]`);
    for (const [key, value] of Object.entries(keys)) {
      if (typeof value !== "string") continue;
      const scrub = scrubGVariant(value, identity);
      lines.push(`${key}=${scrub?.text ?? value}`);
      if (scrub !== undefined) decoded.push(scrub.decoded);
    }
    lines.push("");
  }
  const text = lines.join("\n");
  return {
    text,
    holdsIdentity:
      identityLeftIn([text, ...decoded].join("\n"), identity) !== undefined,
  };
};

const plainScrub = (text: string, identity: HostIdentity): TextScrub => {
  const scrubbed = scrubHostIdentity(text, identity);
  return { text: scrubbed, decoded: scrubbed };
};

interface Seed {
  readonly home: string;
  readonly format: string | null;
}

const seedText = (bytes: Buffer, { home, format }: Seed) => {
  if (bytes.length > MAX_SCRUBBED_BYTES) return undefined;
  const utf16 = decodeStateUtf16(bytes);
  if (utf16 !== undefined) {
    return {
      text: utf16.text,
      format: textSyntaxFormat(home, utf16.text),
      encode: (scrubbed: string) => {
        const encoded = Buffer.from(scrubbed, "utf16le");
        if (utf16.order === "be") encoded.swap16();
        return Buffer.concat([bytes.subarray(0, 2), encoded]);
      },
    };
  }
  if (!isTextualFormat(format)) return undefined;
  try {
    const text = decodeStrictUtf8(bytes, "preserve");
    return {
      text,
      encode: (scrubbed: string) => Buffer.from(scrubbed, "utf8"),
      format: format === "text" ? textSyntaxFormat(home, text) : format,
    };
  } catch {
    return undefined;
  }
};

const holdsIdentity = (bytes: Buffer, identity: HostIdentity): boolean => {
  if (bytes.length > MAX_SCRUBBED_BYTES)
    return identitySpellings(identity).some((spelling) =>
      bytes.includes(spelling),
    );
  const latin1 = (value: string | null) =>
    value === null ? null : Buffer.from(value).toString("latin1");
  return (
    identityLeftIn(bytes.toString("latin1"), {
      home: latin1(identity.home) ?? "",
      hostname: latin1(identity.hostname),
      user: latin1(identity.user),
    }) !== undefined
  );
};

const scrubDocument = (
  bytes: Buffer,
  seed: Seed,
  identity: HostIdentity,
): SeedScrub => {
  const decoded = seedText(bytes, seed);
  if (decoded === undefined)
    return { bytes: undefined, holdsIdentity: holdsIdentity(bytes, identity) };
  const scrub =
    decoded.format === "json"
      ? scrubJson(decoded.text, identity)
      : decoded.format === "xml"
        ? scrubXml(decoded.text, identity)
        : plainScrub(decoded.text, identity);
  return {
    bytes: scrub.text === decoded.text ? undefined : decoded.encode(scrub.text),
    holdsIdentity: identityLeftIn(scrub.decoded, identity) !== undefined,
  };
};

export const scrubSeed = (
  bytes: Buffer,
  seed: Seed,
  identity: HostIdentity,
): SeedScrub => {
  if (!isGzip(bytes)) return scrubDocument(bytes, seed, identity);
  const document = gunzip(bytes, MAX_SCRUBBED_BYTES);
  if (!document.ok)
    return { bytes: undefined, holdsIdentity: holdsIdentity(bytes, identity) };
  const documentSeed =
    seed.format === null
      ? { ...seed, format: detectStateFormat(seed.home, document.value) }
      : seed;
  const scrub = scrubDocument(document.value, documentSeed, identity);
  if (scrub.bytes === undefined && hasExtraField(bytes))
    return {
      bytes: undefined,
      holdsIdentity: scrub.holdsIdentity || holdsIdentity(bytes, identity),
    };
  const shipped = gzipDeterministic(scrub.bytes ?? document.value);
  if (shipped.equals(bytes))
    return { bytes: undefined, holdsIdentity: scrub.holdsIdentity };
  return {
    bytes: shipped,
    holdsIdentity: scrub.holdsIdentity,
    ...(scrub.bytes === undefined ? { recompressed: true as const } : {}),
  };
};
