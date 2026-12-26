export const JAVA_SERIALIZATION_FORMAT = "java-serialization";
export const HEADER_BYTES = 4;
export const MAGIC = 0xaced;
export const VERSION = 5;

export const TC = {
  null: 0x70,
  reference: 0x71,
  classDescriptor: 0x72,
  object: 0x73,
  string: 0x74,
  array: 0x75,
  class: 0x76,
  blockData: 0x77,
  endBlockData: 0x78,
  reset: 0x79,
  blockDataLong: 0x7a,
  exception: 0x7b,
  longString: 0x7c,
  proxyClassDescriptor: 0x7d,
  enum: 0x7e,
} as const;

export const PRIMITIVE_BYTES: ReadonlyMap<string, number> = new Map([
  ["B", 1],
  ["C", 2],
  ["D", 8],
  ["F", 4],
  ["I", 4],
  ["J", 8],
  ["S", 2],
  ["Z", 1],
]);

export const hasJavaSerializationHeader = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  prefix[0] === 0xac &&
  prefix[1] === 0xed &&
  (fileSize < HEADER_BYTES
    ? prefix.length === fileSize
    : prefix[2] === 0 && prefix[3] === VERSION);
