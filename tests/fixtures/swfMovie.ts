import { deflateSync } from "node:zlib";

/** One RECORDHEADER-framed SWF tag, in long form once the payload needs it. */
export const swfTag = (code: number, bytes = Buffer.alloc(0)): Buffer => {
  const long = bytes.length >= 63;
  const header = Buffer.alloc(long ? 6 : 2);
  header.writeUInt16LE((code << 6) | (long ? 63 : bytes.length));
  if (long) header.writeInt32LE(bytes.length, 2);
  return Buffer.concat([header, bytes]);
};

/** A version 13 movie holding `tags` and a closing End tag. */
export const swfMovie = (
  tags: readonly Buffer[],
  signature = "FWS",
): Buffer => {
  // RECT with 6-bit coordinates (-10, 20, -2, 21), followed by 24.5 fps and 1 frame.
  const rectAndFrames = Buffer.from([0x36, 0xca, 0x7c, 0xa8, 0x80, 24, 1, 0]);
  const body = Buffer.concat([rectAndFrames, ...tags, swfTag(0)]);
  const header = Buffer.alloc(8);
  header.write(signature);
  header[3] = 13;
  header.writeUInt32LE(header.length + body.length, 4);
  return Buffer.concat([
    header,
    signature === "CWS" ? deflateSync(body) : body,
  ]);
};

/** A DefineBinaryData tag with a zero reserved field. */
export const swfBinaryData = (id: number, bytes: Buffer): Buffer => {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(id);
  return swfTag(87, Buffer.concat([header, bytes]));
};
