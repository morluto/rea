import { deflateSync, zstdCompressSync } from "node:zlib";

export interface QtFixtureFile {
  readonly path: string;
  readonly data: string | Buffer;
  readonly compression?: "none" | "zlib" | "zstd";
  readonly language?: number;
  readonly territory?: number;
  readonly modifiedMs?: bigint;
}

export interface QtTableOptions {
  readonly version?: 1 | 2 | 3;
  readonly badHash?: boolean;
}

interface TreeNode {
  readonly name: string;
  readonly children: TreeNode[];
  readonly file?: QtFixtureFile;
}

const u16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
};

const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

const hashOf = (name: string): number => {
  let hash = 0n;
  for (let index = 0; index < name.length; index++) {
    hash = ((hash << 4n) + BigInt(name.charCodeAt(index))) & 0xffffffffn;
    hash ^= (hash & 0xf0000000n) >> 23n;
    hash &= 0x0fffffffn;
  }
  return Number(hash);
};

const FLAGS = { none: 0, zlib: 1, zstd: 4 } as const;

const storedBytes = ({ data, compression = "none" }: QtFixtureFile): Buffer => {
  const bytes = Buffer.from(data);
  const stored =
    compression === "none"
      ? bytes
      : compression === "zlib"
        ? Buffer.concat([u32(bytes.length), deflateSync(bytes)])
        : zstdCompressSync(bytes);
  return Buffer.concat([u32(stored.length), stored]);
};

export const buildQtTables = (
  files: readonly QtFixtureFile[],
  { version = 3, badHash = false }: QtTableOptions = {},
) => {
  const root: TreeNode = { name: "", children: [] };
  for (const file of files) {
    const segments = file.path.split("/");
    const name = segments.pop()!;
    let directory = root;
    for (const segment of segments) {
      let child = directory.children.find(
        (node) => node.name === segment && node.file === undefined,
      );
      if (child === undefined) {
        child = { name: segment, children: [] };
        directory.children.push(child);
      }
      directory = child;
    }
    directory.children.push({ name, children: [], file });
  }
  const order = [root];
  const firstChild: number[] = [];
  for (let index = 0; index < order.length; index++) {
    firstChild.push(order.length);
    order.push(...order[index]!.children);
  }
  const names: Buffer[] = [];
  const nameOffsets = new Map<string, number>();
  const data: Buffer[] = [];
  let namesBytes = 0;
  let dataBytes = 0;
  const nameOffset = (name: string): number => {
    const known = nameOffsets.get(name);
    if (known !== undefined) return known;
    const offset = namesBytes;
    const bytes = Buffer.concat([
      u16(name.length),
      u32(hashOf(name) ^ (badHash ? 1 : 0)),
      Buffer.from(name, "utf16le").swap16(),
    ]);
    names.push(bytes);
    namesBytes += bytes.length;
    nameOffsets.set(name, offset);
    return offset;
  };
  const nodes = order.map((node, index) => {
    const modified = version === 1 ? 0 : 8;
    const time = Buffer.alloc(modified);
    const name = u32(index === 0 ? 0 : nameOffset(node.name));
    if (node.file === undefined)
      return Buffer.concat([
        name,
        u16(2),
        u32(node.children.length),
        u32(firstChild[index]!),
        time,
      ]);
    const { language = 1, territory = 0, compression = "none" } = node.file;
    const offset = dataBytes;
    const stored = storedBytes(node.file);
    data.push(stored);
    dataBytes += stored.length;
    if (modified > 0)
      time.writeBigInt64BE(node.file.modifiedMs ?? 1_700_000_000_000n);
    return Buffer.concat([
      name,
      u16(FLAGS[compression]),
      u16(territory),
      u16(language),
      u32(offset),
      time,
    ]);
  });
  return {
    tree: Buffer.concat(nodes),
    names: Buffer.concat(names),
    data: Buffer.concat(data),
  };
};

export const buildRcc = (
  files: readonly QtFixtureFile[],
  options: QtTableOptions = {},
): Buffer => {
  const { version = 3 } = options;
  const { tree, names, data } = buildQtTables(files, options);
  const headerBytes = version === 3 ? 24 : 20;
  return Buffer.concat([
    Buffer.from("qres"),
    u32(version),
    u32(headerBytes + data.length + names.length),
    u32(headerBytes),
    u32(headerBytes + data.length),
    ...(version === 3 ? [u32(0)] : []),
    data,
    names,
    tree,
  ]);
};

export const embedQtTables = (
  carrier: Buffer,
  tables: ReturnType<typeof buildQtTables>,
  {
    order,
    alignment,
  }: {
    readonly order: "tree-first" | "data-first";
    readonly alignment: number;
  },
): Buffer => {
  const parts =
    order === "tree-first"
      ? [tables.tree, tables.names, tables.data]
      : [tables.data, tables.names, tables.tree];
  let bytes = Buffer.concat([carrier, Buffer.alloc(3, 0xcc)]);
  for (const part of parts) {
    const padding = (alignment - (bytes.length % alignment)) % alignment;
    bytes = Buffer.concat([bytes, Buffer.alloc(padding), part]);
  }
  return Buffer.concat([bytes, Buffer.alloc(5, 0xcc)]);
};
