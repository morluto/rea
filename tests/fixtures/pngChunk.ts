import { crc32, deflateSync } from "node:zlib";

export const pngChunk = (type: string, data: Buffer): Buffer => {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(
    crc32(chunk.subarray(4, 8 + data.length)),
    8 + data.length,
  );
  return chunk;
};

export const pngFromIdat = (
  width: number,
  height: number,
  colorType: number,
  compressed: Buffer,
  transparency?: Buffer,
  bitDepth = 8,
  palette?: Buffer,
): Buffer => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = bitDepth;
  header[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    ...(palette === undefined ? [] : [pngChunk("PLTE", palette)]),
    ...(transparency === undefined ? [] : [pngChunk("tRNS", transparency)]),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
};

export const grayscale16Png = () =>
  pngFromIdat(1, 1, 0, deflateSync(Buffer.from([0, 30, 15])), undefined, 16);

export const animatedPngFixture = (animateDefaultImage: boolean) => {
  const black = [0, 0, 0, 255];
  const fallback = pngFromIdat(
    2,
    1,
    6,
    deflateSync(Buffer.from([0, ...black, ...black])),
  );
  const animation = Buffer.alloc(8);
  animation.writeUInt32BE(animateDefaultImage ? 2 : 1, 0);
  const frame = (sequence: number) => {
    const control = Buffer.alloc(26);
    control.writeUInt32BE(sequence, 0);
    control.writeUInt32BE(2, 4);
    control.writeUInt32BE(1, 8);
    control.writeUInt16BE(1, 20);
    control.writeUInt16BE(10, 22);
    return pngChunk("fcTL", control);
  };
  const frameData = Buffer.concat([
    Buffer.alloc(4),
    deflateSync(Buffer.from([0, ...black, 255, 0, 0, 255])),
  ]);
  frameData.writeUInt32BE(animateDefaultImage ? 2 : 1, 0);
  const animated = Buffer.concat([
    fallback.subarray(0, 33),
    pngChunk("acTL", animation),
    ...(animateDefaultImage ? [frame(0)] : []),
    fallback.subarray(33, -12),
    frame(animateDefaultImage ? 1 : 0),
    pngChunk("fdAT", frameData),
    fallback.subarray(-12),
  ]);
  return { fallback, animated };
};
