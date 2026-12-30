import { BinaryReader } from "../binaryContainer.js";
import type { JavaCardCapMetadata } from "../formatMetadata/javaCardCapMetadata.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

const COMPONENT_PREFIX_BYTES = 3;
export const JAVA_CARD_COMPONENT_MAX_BYTES = COMPONENT_PREFIX_BYTES + 0xffff;

const HEADER_TAG = 1;
const APPLET_TAG = 3;
const HEADER_MAGIC = 0xdecaffed;
const ACC_INT = 0x01;
const ACC_EXPORT = 0x02;
const ACC_APPLET = 0x04;
const ACC_EXTENDED = 0x08;
const KNOWN_HEADER_FLAGS = ACC_INT | ACC_EXPORT | ACC_APPLET | ACC_EXTENDED;
const MIN_AID_BYTES = 5;
const MAX_AID_BYTES = 16;

const COMPONENT_PATH = /(?:^|\/)javacard\/([^/]+)\.capx?$/iu;

export const parseJavaCardComponentPath = (
  path: string,
): { readonly directory: string; readonly name: string } | undefined => {
  const name = COMPONENT_PATH.exec(path)?.[1];
  if (name === undefined) return undefined;
  return { directory: path.slice(0, path.lastIndexOf("/")), name };
};

export type JavaCardHeader =
  | ({
      readonly status: "read";
      readonly unknownFlags: number;
    } & Pick<JavaCardCapMetadata, "format_version" | "flags" | "package">)
  | {
      readonly status: "unsupported";
      readonly format_version: string;
      readonly flags: number;
      readonly unknownFlags: number;
      readonly package: null;
    };

const component = (
  bytes: Uint8Array,
  tag: number,
): BinaryReader | undefined => {
  if (bytes.length < COMPONENT_PREFIX_BYTES) return undefined;
  const reader = new BinaryReader(Buffer.from(bytes), false, "java-card-cap");
  return reader.u8(0) === tag &&
    reader.u16(1) === bytes.length - COMPONENT_PREFIX_BYTES
    ? reader
    : undefined;
};

const aidAt = (reader: BinaryReader, at: number): string | undefined => {
  const length = reader.bytes[at];
  return length === undefined ||
    length < MIN_AID_BYTES ||
    length > MAX_AID_BYTES ||
    at + 1 + length > reader.bytes.length
    ? undefined
    : reader.bytes.toString("hex", at + 1, at + 1 + length);
};

const versionAt = (reader: BinaryReader, at: number): string =>
  `${String(reader.u8(at + 1))}.${String(reader.u8(at))}`;

export const parseJavaCardHeader = (
  bytes: Uint8Array,
): JavaCardHeader | undefined => {
  const reader = component(bytes, HEADER_TAG);
  if (
    reader === undefined ||
    bytes.length < 13 ||
    reader.u32(3) !== HEADER_MAGIC
  )
    return undefined;
  const format_version = versionAt(reader, 7);
  const flags = reader.u8(9);
  const unknownFlags = flags & ~KNOWN_HEADER_FLAGS;
  if ((flags & ACC_EXTENDED) !== 0)
    return {
      status: "unsupported",
      format_version,
      flags,
      unknownFlags,
      package: null,
    };
  const aid = aidAt(reader, 12);
  if (aid === undefined) return undefined;
  const nameAt = 13 + aid.length / 2;
  let name: string | null = null;
  if (nameAt < bytes.length) {
    const length = reader.u8(nameAt);
    if (nameAt + 1 + length !== bytes.length) return undefined;
    if (length > 0) {
      name = decodeUtf8PreservingBomOrNull(
        reader.range(nameAt + 1, length, "package name"),
      );
      if (name === null) return undefined;
    }
  }
  return {
    status: "read",
    format_version,
    flags,
    unknownFlags,
    package: { aid, version: versionAt(reader, 10), name },
  };
};

export const parseJavaCardApplets = (
  bytes: Uint8Array,
): JavaCardCapMetadata["applets"] | undefined => {
  const reader = component(bytes, APPLET_TAG);
  if (reader === undefined || bytes.length < 4) return undefined;
  const applets: JavaCardCapMetadata["applets"] = [];
  let at = 4;
  for (let left = reader.u8(3); left > 0; left--) {
    const aid = aidAt(reader, at);
    if (aid === undefined) return undefined;
    at += 1 + aid.length / 2;
    if (at + 2 > bytes.length) return undefined;
    applets.push({ aid, install_method_offset: reader.u16(at) });
    at += 2;
  }
  return at === bytes.length ? applets : undefined;
};
