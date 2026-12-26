import { createRequire } from "node:module";

export interface LzmaBits {
  readonly lc: number;
  readonly lp: number;
  readonly pb: number;
}

export const encodeLzmaBlock = (
  data: Buffer,
  options?: { readonly endMarker?: boolean; readonly bits?: LzmaBits },
): Buffer => {
  const require = createRequire(import.meta.url);
  const lzma = require("lzma-purejs") as {
    compressFile(
      input:
        | Buffer
        | {
            readByte(): number;
            read?(buffer: number[], offset: number, length: number): number;
            eof?(): boolean;
          },
      output?: undefined,
      props?: LzmaBits,
    ): Buffer | Uint8Array;
  };
  if (!options?.endMarker) {
    const alone = Buffer.from(
      lzma.compressFile(data, undefined, options?.bits),
    );
    return Buffer.concat([alone.subarray(0, 5), alone.subarray(13)]);
  }
  let position = 0;
  const alone = Buffer.from(
    lzma.compressFile({
      readByte() {
        return position < data.length ? data[position++]! : -1;
      },
      read(buffer: number[], offset: number, length: number) {
        let count = 0;
        while (count < length && position < data.length)
          buffer[offset + count++] = data[position++]!;
        return count;
      },
      eof() {
        return position >= data.length;
      },
    }),
  );
  return Buffer.concat([alone.subarray(0, 5), alone.subarray(13)]);
};
