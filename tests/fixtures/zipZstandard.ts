import { crc32, zstdCompressSync } from "node:zlib";

/** A valid independent raw-block frame; its window is unrelated to its tiny output. */
export const zstandardWindowFrameFixture = (windowDescriptor: number) => {
  const content = Buffer.from("REA independent frame control\n");
  const compressed = Buffer.from(
    "28b52ffd0090f1000052454120696e646570656e64656e74206672616d6520636f6e74726f6c0a",
    "hex",
  );
  compressed[5] = windowDescriptor;
  return { content, compressed };
};

/** One non-Zip64 member, independently framed from the PKWARE APPNOTE records. */
export const zstandardZipFixture = (
  content: Buffer,
  options: {
    readonly method?: number;
    readonly crc?: number;
    readonly declaredSize?: number;
    readonly compressed?: Buffer;
    readonly name?: string;
  } = {},
): Buffer => {
  const name = Buffer.from(options.name ?? "member.txt");
  const compressed = options.compressed ?? zstdCompressSync(content);
  const method = options.method ?? 93;
  const checksum = options.crc ?? crc32(content);
  const declaredSize = options.declaredSize ?? content.length;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(63, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(0x5021, 12); // 2020-01-01, DOS date.
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(declaredSize, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(63, 4);
  central.writeUInt16LE(63, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(0x5021, 14);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(declaredSize, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + compressed.length, 16);
  return Buffer.concat([local, name, compressed, central, name, end]);
};

/** One required package member that needs an unsupported Zstandard feature. */
export const zstandardZipRefusalFixture = (
  name: string,
  kind: "window" | "dictionary",
): Buffer => {
  const { content, compressed } = zstandardWindowFrameFixture(
    kind === "window" ? 0x90 : 0x50,
  );
  if (kind === "window")
    return zstandardZipFixture(content, { name, compressed });
  // The frame descriptor now announces a one-byte dictionary ID after the window byte.
  compressed[4] = 1;
  return zstandardZipFixture(content, {
    name,
    compressed: Buffer.concat([
      compressed.subarray(0, 6),
      Buffer.of(1),
      compressed.subarray(6),
    ]),
  });
};
