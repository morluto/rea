import { peOverlayImage } from "./PeOverlay.fixture.js";

/** Options for one synthetic NSIS first header and its header block. */
export interface NsisFixtureOptions {
  readonly flags?: number;
  readonly headerLength?: number;
  /** Bytes after the first header, before the CRC. */
  readonly stream?: Buffer;
  /** Declared length_of_all_following_data; defaults to the real length. */
  readonly dataLength?: number;
  readonly noCrc?: boolean;
  readonly padding?: number;
}

/** A non-solid compressed block: size word with the high bit, then the stream. */
export const nsisCompressedBlock = (stream: Buffer): Buffer => {
  const word = Buffer.alloc(4);
  word.writeUInt32LE((stream.length | 0x80000000) >>> 0, 0);
  return Buffer.concat([word, stream]);
};

/** A stored block: the plain size word, then the bytes. */
export const nsisStoredBlock = (stream: Buffer): Buffer => {
  const word = Buffer.alloc(4);
  word.writeUInt32LE(stream.length, 0);
  return Buffer.concat([word, stream]);
};

/** Five LZMA property bytes (lc/lp/pb, 8 MiB dictionary) and a zero range byte. */
export const LZMA_STREAM = Buffer.from([
  0x5d, 0x00, 0x00, 0x80, 0x00, 0x00, 0x11, 0x22, 0x33,
]);

/** The leading bytes of an NSIS bzip2 stream (0x31, then a byte below 14). */
export const BZIP2_STREAM = Buffer.from([0x31, 0x07, 0x59, 0x26, 0x53]);

/** Bytes that match neither probe, as raw deflate would. */
export const DEFLATE_STREAM = Buffer.from([0xed, 0xbd, 0x07, 0x60, 0x1c, 0x49]);

/** NSIS first header followed by `stream` and a CRC placeholder. */
export const nsisFirstHeader = (options: NsisFixtureOptions = {}): Buffer => {
  const stream = options.stream ?? nsisStoredBlock(Buffer.alloc(16, 1));
  const crc = options.noCrc === true ? 0 : 4;
  const bytes = Buffer.alloc(28 + stream.length + crc);
  bytes.writeUInt32LE(
    ((options.flags ?? 0) | (options.noCrc === true ? 4 : 0)) >>> 0,
    0,
  );
  bytes.writeUInt32LE(0xdeadbeef, 4);
  bytes.write("NullsoftInst", 8, "latin1");
  bytes.writeUInt32LE(options.headerLength ?? 300, 20);
  bytes.writeUInt32LE(options.dataLength ?? bytes.length, 24);
  stream.copy(bytes, 28);
  return bytes;
};

/** A PE image whose overlay is the given NSIS data at a 512-byte boundary. */
export const nsisInstallerImage = (
  options: NsisFixtureOptions & { readonly plus?: boolean } = {},
): Buffer =>
  peOverlayImage({
    plus: options.plus === true,
    trailing: Buffer.concat([
      Buffer.alloc(options.padding ?? 0),
      nsisFirstHeader(options),
    ]),
  });
