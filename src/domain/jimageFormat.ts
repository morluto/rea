import { matchesMagic } from "./binaryContainer.js";

export const JIMAGE_HEADER_BYTES = 28;
export const JIMAGE_MAJOR_VERSION = 1;

const LITTLE_ENDIAN_MAGIC = Buffer.from([0xda, 0xda, 0xfe, 0xca]);
const BIG_ENDIAN_MAGIC = Buffer.from([0xca, 0xfe, 0xda, 0xda]);

export type JimageByteOrder = "little" | "big";

export const jimageByteOrder = (
  prefix: Uint8Array,
): JimageByteOrder | undefined => {
  if (matchesMagic(prefix, LITTLE_ENDIAN_MAGIC)) return "little";
  return matchesMagic(prefix, BIG_ENDIAN_MAGIC) ? "big" : undefined;
};

export const JIMAGE_LOCATION_ATTRIBUTES = {
  module: 1,
  parent: 2,
  base: 3,
  extension: 4,
  offset: 5,
  storedSize: 6,
  size: 7,
  previewFlags: 8,
} as const;

const TREE_MODULES: ReadonlySet<string> = new Set(["modules", "packages"]);
const TREE_ROOTS: ReadonlySet<string> = new Set(["/modules", "/packages"]);

export const isJimageTreeRecord = (module: string, name: string): boolean =>
  module === "" ? TREE_ROOTS.has(name) : TREE_MODULES.has(module);

export const JIMAGE_TREE_ROOT_NAMES = [...TREE_ROOTS];
