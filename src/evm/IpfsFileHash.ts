import { createHash } from "node:crypto";

const CHUNK_BYTES = 262_144;
const MAX_LINKS = 174;

export const IPFS_MAX_FILE_BYTES = CHUNK_BYTES * MAX_LINKS;
const UNIXFS_FILE = 2;

const varint = (value: number): Buffer => {
  const bytes: number[] = [];
  let rest = value;
  do {
    const low = rest % 128;
    rest = Math.floor(rest / 128);
    bytes.push(rest > 0 ? low + 128 : low);
  } while (rest > 0);
  return Buffer.from(bytes);
};
const numberField = (field: number, value: number): Buffer =>
  Buffer.concat([varint(field * 8), varint(value)]);
const bytesField = (field: number, value: Uint8Array): Buffer =>
  Buffer.concat([varint(field * 8 + 2), varint(value.length), value]);

const multihash = (node: Uint8Array): Buffer =>
  Buffer.concat([
    Buffer.from([0x12, 0x20]),
    createHash("sha256").update(node).digest(),
  ]);

const leaf = (data: Uint8Array) => {
  const unixfs = Buffer.concat([
    numberField(1, UNIXFS_FILE),
    ...(data.length > 0 ? [bytesField(2, data)] : []),
    numberField(3, data.length),
  ]);
  const node = bytesField(1, unixfs);
  return { hash: multihash(node), nodeBytes: node.length, data: data.length };
};

export const ipfsFileMultihash = (content: Uint8Array): Buffer | undefined => {
  if (content.length > IPFS_MAX_FILE_BYTES) return undefined;
  if (content.length <= CHUNK_BYTES) return leaf(content).hash;
  const leaves = [];
  for (let start = 0; start < content.length; start += CHUNK_BYTES)
    leaves.push(leaf(content.subarray(start, start + CHUNK_BYTES)));
  const links = leaves.map(({ hash, nodeBytes }) =>
    bytesField(
      2,
      Buffer.concat([
        bytesField(1, hash),
        bytesField(2, Buffer.alloc(0)),
        numberField(3, nodeBytes),
      ]),
    ),
  );
  const unixfs = Buffer.concat([
    numberField(1, UNIXFS_FILE),
    numberField(3, content.length),
    ...leaves.map(({ data }) => numberField(4, data)),
  ]);
  return multihash(Buffer.concat([...links, bytesField(1, unixfs)]));
};

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export const ipfsFileCid = (content: Uint8Array): string | undefined => {
  const hash = ipfsFileMultihash(content);
  if (hash === undefined) return undefined;
  let value = BigInt(`0x${hash.toString("hex")}`);
  let text = "";
  for (; value > 0n; value /= 58n) text = BASE58[Number(value % 58n)]! + text;
  return text;
};
