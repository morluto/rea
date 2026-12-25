import { deflateSync } from "node:zlib";

export interface BethesdaFixtureFile {
  readonly path: string;
  readonly content: Buffer;
  readonly compressed?: boolean;
  readonly packed?: Buffer;
  readonly declaredSize?: number;
}

export interface BsaFixtureOptions {
  readonly version?: number;
  readonly flags?: number;
  readonly tail?: Buffer;
}

const cstring = (text: string): Buffer => Buffer.from(`${text}\0`, "latin1");
const u32 = (...values: readonly number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  return bytes;
};
const packedBytes = (file: BethesdaFixtureFile): Buffer =>
  file.packed ?? deflateSync(file.content);

export const bsaFixture = (
  files: readonly BethesdaFixtureFile[],
  { version = 104, flags = 3, tail = Buffer.alloc(0) }: BsaFixtureOptions = {},
): Buffer => {
  const directories = new Map<string, BethesdaFixtureFile[]>();
  for (const file of files) {
    const name = file.path.slice(0, Math.max(0, file.path.lastIndexOf("\\")));
    const members = directories.get(name);
    if (members === undefined) directories.set(name, [file]);
    else members.push(file);
  }
  const recordBytes = version === 105 ? 24 : 16;
  const directoryNames = [...directories.keys()].map(cstring);
  const ordered = [...directories.values()].flat();
  const fileNames =
    (flags & 2) === 0
      ? Buffer.alloc(0)
      : Buffer.concat(
          ordered.map((file) =>
            cstring(file.path.slice(file.path.lastIndexOf("\\") + 1)),
          ),
        );
  const directoryNameBytes = Buffer.concat(directoryNames).length;
  let dataOffset =
    36 +
    directories.size * recordBytes +
    ((flags & 1) === 0 ? 0 : directoryNameBytes + directories.size) +
    ordered.length * 16 +
    fileNames.length;
  const data: Buffer[] = [];
  const records = ordered.map((file, index) => {
    const compressed = file.compressed ?? (flags & 4) !== 0;
    const stored = Buffer.concat([
      version > 103 && (flags & 0x100) !== 0
        ? Buffer.concat([
            Buffer.from([file.path.length]),
            Buffer.from(file.path, "latin1"),
          ])
        : Buffer.alloc(0),
      ...(compressed
        ? [u32(file.declaredSize ?? file.content.length), packedBytes(file)]
        : [file.content]),
    ]);
    const toggle = compressed !== ((flags & 4) !== 0) ? 0x4000_0000 : 0;
    const record = Buffer.concat([
      Buffer.alloc(8, index + 1),
      u32(stored.length + toggle, dataOffset),
    ]);
    data.push(stored);
    dataOffset += stored.length;
    return record;
  });
  let next = 0;
  const blocks = [...directories.values()].map((members, index) => {
    const name = directoryNames[index]!;
    const block = Buffer.concat([
      ...((flags & 1) === 0 ? [] : [Buffer.from([name.length]), name]),
      ...records.slice(next, next + members.length),
    ]);
    next += members.length;
    return block;
  });
  return Buffer.concat([
    Buffer.from("BSA\0", "latin1"),
    u32(
      version,
      36,
      flags,
      directories.size,
      ordered.length,
      directoryNameBytes,
      fileNames.length,
      1,
    ),
    ...[...directories.values()].map((members) => {
      const record = Buffer.alloc(recordBytes);
      record.writeUInt32LE(members.length, 8);
      return record;
    }),
    ...blocks,
    fileNames,
    ...data,
    tail,
  ]);
};

export const ba2Fixture = (
  files: readonly BethesdaFixtureFile[],
  {
    version = 1,
    type = "GNRL",
    compression = 0,
    names = true,
    nameEncoding = "latin1",
  }: {
    readonly version?: number;
    readonly type?: string;
    readonly compression?: number;
    readonly names?: boolean;
    readonly nameEncoding?: "latin1" | "utf8";
  } = {},
): Buffer => {
  const extra =
    version === 3
      ? u32(1, 0, compression)
      : version === 2
        ? u32(1, 0)
        : Buffer.alloc(0);
  let dataOffset = 24 + extra.length + files.length * 36;
  const data: Buffer[] = [];
  const records = files.map((file, index) => {
    const compressed = file.compressed === true;
    const stored = compressed ? packedBytes(file) : file.content;
    const record = Buffer.alloc(36, index + 1);
    record.writeUInt32LE(0x0010_0100, 12);
    record.writeBigUInt64LE(BigInt(dataOffset), 16);
    record.writeUInt32LE(compressed ? stored.length : 0, 24);
    record.writeUInt32LE(file.declaredSize ?? file.content.length, 28);
    record.writeUInt32LE(0xbaad_f00d, 32);
    data.push(stored);
    dataOffset += stored.length;
    return record;
  });
  const header = Buffer.alloc(24);
  header.write("BTDX", 0, "latin1");
  header.writeUInt32LE(version, 4);
  header.write(type, 8, "latin1");
  header.writeUInt32LE(files.length, 12);
  header.writeBigUInt64LE(names ? BigInt(dataOffset) : 0n, 16);
  return Buffer.concat([
    header,
    extra,
    ...records,
    ...data,
    ...(names
      ? files.map((file) => {
          const name = Buffer.from(file.path, nameEncoding);
          const length = Buffer.alloc(2);
          length.writeUInt16LE(name.length);
          return Buffer.concat([length, name]);
        })
      : []),
  ]);
};
