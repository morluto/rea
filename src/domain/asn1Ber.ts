import { ParseFailureError, type ParseFailure } from "./parseFailure.js";

export type Asn1TagClass = "universal" | "application" | "context" | "private";

export interface Asn1BerNode {
  readonly tag: number;
  readonly tagClass: Asn1TagClass;
  readonly tagNumber: number;
  readonly constructed: boolean;
  readonly lengthForm: "definite" | "indefinite";
  readonly nonMinimalLength: boolean;
  readonly start: number;
  readonly contentStart: number;
  readonly contentEnd: number;
  readonly end: number;
  readonly content: Buffer;
  readonly children: readonly Asn1BerNode[];
}

export interface Asn1BerHeader {
  readonly tag: number;
  readonly tagClass: Asn1TagClass;
  readonly tagNumber: number;
  readonly constructed: boolean;
  readonly identifierLength: number;
  readonly headerLength: number;
  readonly length: number | null;
}

export const ASN1_MAX_TAG_NUMBER_OCTETS = 5;

const TAG_CLASSES: readonly Asn1TagClass[] = [
  "universal",
  "application",
  "context",
  "private",
];

export interface Asn1BerConstraint {
  readonly resource: "nodes" | "depth";
  readonly limit: number;
}

type Asn1BerFailureKind = "malformed" | "limit" | "truncated";

export class Asn1BerFailure extends ParseFailureError<Asn1BerFailureKind> {
  constructor(
    failure: Extract<ParseFailure, { readonly kind: Asn1BerFailureKind }>,
    readonly constraint: Asn1BerConstraint | null = null,
  ) {
    super(failure);
    this.name = "Asn1BerFailure";
  }
}

interface Budget {
  remaining: number;
}

const fail = (
  detail: string,
  constraint: Asn1BerConstraint | null = null,
): never => {
  throw new Asn1BerFailure(
    constraint === null
      ? { kind: "malformed", format: "asn1-ber", detail }
      : {
          kind: "limit",
          format: "asn1-ber",
          detail,
          limit: {
            name: constraint.resource === "nodes" ? "asn1_nodes" : "asn1_depth",
            maximum: constraint.limit,
          },
        },
    constraint,
  );
};

const truncated = (
  detail: string,
  offset: number,
  end: number,
  field: "header" | "value",
  requiredBytes: number,
): never => {
  throw new Asn1BerFailure({
    kind: "truncated",
    format: "asn1-ber",
    detail,
    offset,
    field,
    extent: { availableBytes: Math.max(0, end - offset), requiredBytes },
  });
};

const readTagNumber = (
  bytes: Uint8Array,
  offset: number,
  end: number,
): { tagNumber: number; next: number } => {
  let tagNumber = 0;
  let cursor = offset + 1;
  for (let count = 0; ; count += 1) {
    if (count >= ASN1_MAX_TAG_NUMBER_OCTETS)
      return fail(
        `High-tag-number form at byte ${String(offset)} exceeds ${String(ASN1_MAX_TAG_NUMBER_OCTETS)} octets.`,
      );
    const byte = cursor < end ? bytes[cursor] : undefined;
    if (byte === undefined)
      return truncated(
        "Truncated ASN.1 high tag number.",
        offset,
        end,
        "header",
        cursor + 2 - offset,
      );
    if (count === 0 && byte === 0x80)
      return fail(
        `High-tag-number form at byte ${String(offset)} has a leading zero octet.`,
      );
    tagNumber = tagNumber * 128 + (byte & 0x7f);
    cursor += 1;
    if ((byte & 0x80) === 0) break;
  }
  if (tagNumber < 0x1f)
    return fail(
      `High-tag-number form at byte ${String(offset)} encodes tag number ${String(tagNumber)}, which needs the low-tag form.`,
    );
  return { tagNumber, next: cursor };
};

export const readAsn1BerHeader = (
  bytes: Uint8Array,
  offset = 0,
  end: number = bytes.length,
): Asn1BerHeader => {
  const tag = offset < end ? bytes[offset] : undefined;
  if (tag === undefined || (offset + 2 > end && (tag & 0x1f) !== 0x1f))
    return truncated(
      "Truncated ASN.1 tag or length.",
      offset,
      end,
      "header",
      2,
    );
  if (tag === 0)
    return fail(
      "Unexpected end-of-contents marker outside an indefinite value.",
    );
  const constructed = (tag & 0x20) !== 0;
  const tagClass = TAG_CLASSES[tag >> 6] ?? "universal";
  let tagNumber = tag & 0x1f;
  let cursor = offset + 1;
  if (tagNumber === 0x1f)
    ({ tagNumber, next: cursor } = readTagNumber(bytes, offset, end));
  const identifierLength = cursor - offset;
  const lengthByte = cursor < end ? bytes[cursor] : undefined;
  if (lengthByte === undefined)
    return truncated(
      "Truncated ASN.1 length.",
      offset,
      end,
      "header",
      identifierLength + 1,
    );
  cursor += 1;
  const base = { tag, tagClass, tagNumber, constructed, identifierLength };
  if (lengthByte === 0x80) {
    if (!constructed)
      return fail("Primitive ASN.1 values cannot use indefinite length.");
    return { ...base, headerLength: cursor - offset, length: null };
  }
  let length = 0;
  if ((lengthByte & 0x80) === 0) length = lengthByte;
  else {
    const width = lengthByte & 0x7f;
    if (width > 4) return fail("Unsupported ASN.1 long-form length width.");
    if (cursor + width > end)
      return truncated(
        "Truncated ASN.1 long length.",
        offset,
        end,
        "header",
        cursor + width - offset,
      );
    for (let index = 0; index < width; index += 1) {
      const byte = bytes[cursor];
      if (byte === undefined)
        return truncated(
          "Truncated ASN.1 length.",
          offset,
          end,
          "header",
          cursor + width - offset,
        );
      length = length * 256 + byte;
      cursor += 1;
    }
  }
  return { ...base, headerLength: cursor - offset, length };
};

const minimalWidth = (length: number): number =>
  length < 0x100 ? 1 : length < 0x10000 ? 2 : length < 0x1000000 ? 3 : 4;

export const hasNonMinimalAsn1Length = (header: Asn1BerHeader): boolean => {
  if (header.length === null) return false;
  const octets = header.headerLength - header.identifierLength;
  return (
    octets !== (header.length < 0x80 ? 1 : 1 + minimalWidth(header.length))
  );
};

export const isCanonicalDerBoolean = (content: Uint8Array): boolean =>
  content.length === 1 && (content[0] === 0 || content[0] === 0xff);

export const hasRedundantAsn1IntegerSign = (content: Uint8Array): boolean => {
  if (content.length < 2) return false;
  const first = content[0]!;
  const negative = (content[1]! & 0x80) !== 0;
  return first === (negative ? 0xff : 0x00);
};

export class Asn1BerReader {
  readonly #budget: Budget;

  constructor(
    readonly bytes: Buffer,
    readonly maxNodes: number,
    readonly maxDepth = 32,
  ) {
    this.#budget = { remaining: maxNodes };
  }

  read(offset = 0, end = this.bytes.length, depth = 0): Asn1BerNode {
    if (depth > this.maxDepth)
      return fail(`ASN.1 nesting exceeds ${String(this.maxDepth)} levels.`, {
        resource: "depth",
        limit: this.maxDepth,
      });
    if (this.#budget.remaining <= 0)
      return fail(
        `ASN.1 value count exceeds the ${String(this.maxNodes)}-node budget.`,
        { resource: "nodes", limit: this.maxNodes },
      );
    this.#budget.remaining -= 1;
    const header = readAsn1BerHeader(this.bytes, offset, end);
    const { tag, tagClass, tagNumber, constructed } = header;
    const indefinite = header.length === null;
    const contentStart = offset + header.headerLength;
    const children: Asn1BerNode[] = [];
    let contentEnd =
      header.length === null ? null : contentStart + header.length;
    if (contentEnd !== null && contentEnd > end)
      return truncated(
        "ASN.1 value exceeds its parent.",
        offset,
        end,
        "value",
        contentEnd - offset,
      );
    const childEnd = contentEnd ?? end;
    if (constructed) {
      let at = contentStart;
      while (at < childEnd) {
        if (indefinite && this.bytes[at] === 0) {
          if (at + 1 === childEnd)
            return truncated(
              "Truncated ASN.1 end-of-contents marker.",
              offset,
              end,
              "value",
              end - offset + 1,
            );
          if (this.bytes[at + 1] === 0) {
            contentEnd = at;
            break;
          }
        }
        const child = this.read(at, childEnd, depth + 1);
        children.push(child);
        at = child.end;
      }
    }
    if (contentEnd === null)
      return truncated(
        "Indefinite ASN.1 value has no end-of-contents marker.",
        offset,
        end,
        "value",
        end - offset + 2,
      );
    return {
      tag,
      tagClass,
      tagNumber,
      constructed,
      lengthForm: indefinite ? "indefinite" : "definite",
      nonMinimalLength: hasNonMinimalAsn1Length(header),
      start: offset,
      contentStart,
      contentEnd,
      end: indefinite ? contentEnd + 2 : contentEnd,
      content: this.bytes.subarray(contentStart, contentEnd),
      children,
    };
  }
}
