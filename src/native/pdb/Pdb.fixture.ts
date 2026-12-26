export const PDB_FIXTURE_IDENTITY = {
  version: 20000404,
  signature: 0x5e96_1157,
  age: 1,
  guid: "7f1ffd11-7e56-4002-b5f3-4deb28ec631a",
} as const;

const SUPERBLOCK_BYTES = 56;
const NIL = 0xffffffff;

export interface MsfFixtureOptions {
  readonly blockSize?: number;
  readonly streams: readonly (Buffer | null)[];
  readonly trailingBytes?: number;
  readonly streamSizes?: Readonly<Record<number, number>>;
  readonly blockIndexes?: readonly {
    readonly stream: number;
    readonly position: number;
    readonly block: number;
  }[];
  readonly extraDirectoryBytes?: number;
}

const superblock = (
  blockSize: number,
  blockCount: number,
  directoryBytes: number,
  mapBlock: number,
): Buffer => {
  const bytes = Buffer.alloc(SUPERBLOCK_BYTES);
  bytes.write("Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0", 0, "latin1");
  bytes.writeUInt32LE(blockSize, 32);
  bytes.writeUInt32LE(1, 36);
  bytes.writeUInt32LE(blockCount, 40);
  bytes.writeUInt32LE(directoryBytes, 44);
  bytes.writeUInt32LE(mapBlock, 52);
  return bytes;
};

const directoryOf = (
  options: MsfFixtureOptions,
  blocks: readonly (readonly number[])[],
): Buffer => {
  const values = [
    options.streams.length,
    ...options.streams.map(
      (stream, index) => options.streamSizes?.[index] ?? stream?.length ?? NIL,
    ),
    ...blocks.flatMap((list, stream) =>
      list.map(
        (block, position) =>
          options.blockIndexes?.find(
            (change) =>
              change.stream === stream && change.position === position,
          )?.block ?? block,
      ),
    ),
  ];
  const bytes = Buffer.alloc(
    values.length * 4 + (options.extraDirectoryBytes ?? 0),
  );
  values.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  return bytes;
};

export const msfFile = (options: MsfFixtureOptions): Buffer => {
  const blockSize = options.blockSize ?? 512;
  const placed: { readonly block: number; readonly bytes: Buffer }[] = [];
  let next = 3;
  const place = (bytes: Buffer): number[] => {
    const parts: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += blockSize)
      parts.push(bytes.subarray(at, at + blockSize));
    const blocks = parts.map(() => {
      while (next % blockSize === 1 || next % blockSize === 2) next++;
      return next++;
    });
    blocks.reverse();
    parts.forEach((part, index) =>
      placed.push({ block: blocks[index]!, bytes: part }),
    );
    return blocks;
  };
  const streamBlocks = options.streams.map((stream) =>
    stream === null ? [] : place(stream),
  );
  const directory = directoryOf(options, streamBlocks);
  const directoryBlocks = place(directory);
  const map = Buffer.alloc(directoryBlocks.length * 4);
  directoryBlocks.forEach((block, index) =>
    map.writeUInt32LE(block, index * 4),
  );
  const [mapBlock] = place(map);
  const file = Buffer.alloc(next * blockSize + (options.trailingBytes ?? 0));
  superblock(blockSize, next, directory.length, mapBlock!).copy(file);
  for (const { block, bytes } of placed) bytes.copy(file, block * blockSize);
  return file;
};

export const pdbInfoStream = (
  identity: Partial<
    Record<"version" | "signature" | "age", number> & { guid: string }
  > = {},
): Buffer => {
  const { version, signature, age, guid } = {
    ...PDB_FIXTURE_IDENTITY,
    ...identity,
  };
  const bytes = Buffer.alloc(28);
  bytes.writeUInt32LE(version, 0);
  bytes.writeUInt32LE(signature, 4);
  bytes.writeUInt32LE(age, 8);
  const [first, second, third, clock, node] = guid.split("-");
  bytes.writeUInt32LE(Number.parseInt(first!, 16), 12);
  bytes.writeUInt16LE(Number.parseInt(second!, 16), 16);
  bytes.writeUInt16LE(Number.parseInt(third!, 16), 18);
  Buffer.from(`${clock!}${node!}`, "hex").copy(bytes, 20);
  return bytes;
};

export interface PdbModuleFixture {
  readonly name: string | Buffer;
  readonly objectFile: string | Buffer;
  readonly symbolStream?: number;
  readonly sourceFiles?: number;
}

const terminated = (text: string | Buffer): Buffer =>
  Buffer.concat([Buffer.from(text), Buffer.alloc(1)]);

const moduleRecord = (module: PdbModuleFixture): Buffer => {
  const header = Buffer.alloc(64);
  header.writeUInt16LE(module.symbolStream ?? 0xffff, 34);
  header.writeUInt16LE(module.sourceFiles ?? 0, 48);
  const record = Buffer.concat([
    header,
    terminated(module.name),
    terminated(module.objectFile),
  ]);
  return Buffer.concat([record, Buffer.alloc((4 - (record.length % 4)) % 4)]);
};

export interface DbiFixtureOptions {
  readonly modules?: readonly PdbModuleFixture[];
  readonly moduleBytes?: Buffer;
  readonly age?: number;
  readonly version?: number;
  readonly signature?: number;
  readonly buildNumber?: number;
  readonly flags?: number;
  readonly symbolRecordStream?: number;
}

export const dbiStream = (options: DbiFixtureOptions = {}): Buffer => {
  const modules =
    options.moduleBytes ??
    Buffer.concat((options.modules ?? []).map(moduleRecord));
  const header = Buffer.alloc(64);
  header.writeInt32LE(options.signature ?? -1, 0);
  header.writeUInt32LE(options.version ?? 19990903, 4);
  header.writeUInt32LE(options.age ?? 1, 8);
  header.writeUInt16LE(0xffff, 12);
  header.writeUInt16LE(options.buildNumber ?? 0x8e18, 14);
  header.writeUInt16LE(0xffff, 16);
  header.writeUInt16LE(options.symbolRecordStream ?? 0xffff, 20);
  header.writeInt32LE(modules.length, 24);
  header.writeUInt16LE(options.flags ?? 0, 56);
  header.writeUInt16LE(0x8664, 58);
  return Buffer.concat([header, modules]);
};

export const PDB_FIXTURE_MODULES: readonly PdbModuleFixture[] = [
  {
    name: "C:\\src\\main.obj",
    objectFile: "C:\\src\\main.obj",
    symbolStream: 6,
    sourceFiles: 2,
  },
  {
    name: "D:\\crt\\exe_main.obj",
    objectFile: "C:\\VC\\lib\\x64\\MSVCRT.lib",
    symbolStream: 7,
    sourceFiles: 14,
  },
  { name: "Import:KERNEL32.dll", objectFile: "C:\\SDK\\kernel32.lib" },
  { name: "* Linker *", objectFile: "" },
];

export const pdbStreams = (dbi: DbiFixtureOptions = {}): Buffer[] => [
  Buffer.alloc(40),
  pdbInfoStream(),
  Buffer.alloc(80),
  dbiStream({
    modules: PDB_FIXTURE_MODULES,
    symbolRecordStream: 5,
    ...dbi,
  }),
  Buffer.alloc(56),
  Buffer.alloc(700),
];

export const pdbFile = (options: Partial<MsfFixtureOptions> = {}): Buffer =>
  msfFile({ streams: pdbStreams(), ...options });
