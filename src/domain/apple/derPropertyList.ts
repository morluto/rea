import { Asn1BerReader, type Asn1BerNode } from "../asn1Ber.js";
import { decodeAsn1Time, isAsn1TimeTag } from "../asn1Time.js";
import { bufferView } from "../binaryContainer.js";
import { malformedInput, unsupportedInput } from "../parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const DER_PROPERTY_LIST_FORMAT = "der-property-list";

const MAX_NODES = 65_536;
const MAX_DEPTH = 32;

const TAG = {
  boolean: 0x01,
  integer: 0x02,
  octetString: 0x04,
  utf8String: 0x0c,
  sequence: 0x30,
  set: 0x31,
  entitlements: 0x70,
  dictionary: 0xb0,
} as const;

const malformed = (detail: string, node?: Asn1BerNode) =>
  malformedInput(
    DER_PROPERTY_LIST_FORMAT,
    detail,
    node === undefined ? {} : { offset: node.start },
  );

const text = (node: Asn1BerNode, what: string): string => {
  const decoded =
    node.tag === TAG.utf8String
      ? decodeUtf8PreservingBomOrNull(node.content)
      : null;
  if (decoded === null)
    throw malformed(`${what} is not a valid UTF8String`, node);
  return decoded;
};

const dictionary = (node: Asn1BerNode): Record<string, unknown> => {
  const entries = new Map<string, unknown>();
  for (const pair of node.children) {
    const [key, value] = pair.children;
    if (
      pair.tag !== TAG.sequence ||
      key === undefined ||
      value === undefined ||
      pair.children.length !== 2
    )
      throw malformed("Dictionary entry is not a key and value pair", pair);
    const name = text(key, "Dictionary key");
    if (entries.has(name))
      throw malformed(
        `Dictionary declares ${JSON.stringify(name)} more than once`,
        pair,
      );
    entries.set(name, propertyListValue(value));
  }
  return Object.fromEntries(entries);
};

const integer = (node: Asn1BerNode): number | bigint => {
  if (node.content.length === 0) throw malformed("INTEGER is empty", node);
  if (node.content.length > 1) {
    const first = node.content[0]!;
    const second = node.content[1]!;
    if (
      (first === 0x00 && (second & 0x80) === 0) ||
      (first === 0xff && (second & 0x80) !== 0)
    )
      throw malformed("INTEGER is not minimally encoded", node);
  }
  const value = BigInt.asIntN(
    node.content.length * 8,
    BigInt(`0x${node.content.toString("hex")}`),
  );
  const exact = Number(value);
  return Number.isSafeInteger(exact) ? exact : value;
};

const propertyListValue = (node: Asn1BerNode): unknown => {
  if (isAsn1TimeTag(node.tag)) {
    const time = decodeAsn1Time(node.tag, node.content.toString("latin1"));
    if (time.status !== "decoded")
      throw malformed(`${time.label} is not a valid UTC time`, node);
    return new Date(time.iso8601);
  }
  switch (node.tag) {
    case TAG.boolean:
      if (
        node.content.length !== 1 ||
        (node.content[0] !== 0 && node.content[0] !== 0xff)
      )
        throw malformed("BOOLEAN is not a canonical one-byte value", node);
      return node.content[0] !== 0;
    case TAG.integer:
      return integer(node);
    case TAG.octetString:
      return node.content;
    case TAG.utf8String:
      return text(node, "String");
    case TAG.sequence:
      return node.children.map(propertyListValue);
    case TAG.set:
    case TAG.dictionary:
      return dictionary(node);
    case TAG.entitlements:
      return entitlements(node);
    default:
      throw unsupportedInput(
        DER_PROPERTY_LIST_FORMAT,
        `ASN.1 tag 0x${node.tag.toString(16)} is not a supported property-list value`,
        { offset: node.start },
      );
  }
};

const entitlements = (node: Asn1BerNode): Record<string, unknown> => {
  const [version, body] = node.children;
  if (
    version?.tag !== TAG.integer ||
    body?.tag !== TAG.dictionary ||
    node.children.length !== 2
  )
    throw malformed("Entitlements are not a version and dictionary", node);
  if (integer(version) !== 1)
    throw unsupportedInput(
      DER_PROPERTY_LIST_FORMAT,
      `Entitlements version ${String(integer(version))} is not supported`,
      { offset: version.start },
    );
  return dictionary(body);
};

const requireDerLengths = (node: Asn1BerNode): void => {
  if (node.lengthForm === "indefinite")
    throw malformed(
      "DER value uses an indefinite length; DER requires definite lengths",
      node,
    );
  if (node.nonMinimalLength)
    throw malformed("DER value uses a non-minimal length", node);
  for (const child of node.children) requireDerLengths(child);
};

export const decodeDerPropertyList = (
  bytes: Uint8Array,
): Record<string, unknown> => {
  const root = new Asn1BerReader(
    bufferView(bytes),
    MAX_NODES,
    MAX_DEPTH,
  ).read();
  requireDerLengths(root);
  if (root.end !== bytes.length)
    throw malformed(
      `${String(bytes.length - root.end)} byte(s) follow the encoded value`,
    );
  if (root.tag === TAG.entitlements) return entitlements(root);
  if (root.tag === TAG.set || root.tag === TAG.dictionary)
    return dictionary(root);
  throw malformed("Encoded value is not a dictionary", root);
};
