import { createHash } from "node:crypto";
import { z } from "zod";

import { digestSchema } from "./digests.js";

export const DIRECTORY_TREE_DIGEST_ALGORITHM = "rea-directory-tree";
export const DIRECTORY_TREE_DIGEST_VERSION = 1;

const KIND_TAGS = {
  file: 0x01,
  directory: 0x02,
  symlink: 0x03,
  fifo: 0x04,
  socket: 0x05,
  "block-device": 0x06,
  "character-device": 0x07,
} as const;

export type DirectoryTreeMemberKind = keyof typeof KIND_TAGS;

export type DirectoryTreeRecord =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly sha256: string;
    }
  | {
      readonly kind: "symlink";
      readonly path: string;
      readonly targetHex: string;
    }
  | {
      readonly kind: Exclude<DirectoryTreeMemberKind, "file" | "symlink">;
      readonly path: string;
    };

const algorithmFields = {
  algorithm: z.literal(DIRECTORY_TREE_DIGEST_ALGORITHM),
  version: z.literal(DIRECTORY_TREE_DIGEST_VERSION),
};

export const directoryRootDigestSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...algorithmFields,
    status: z.literal("complete"),
    sha256: digestSchema,
    member_count: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  z.strictObject({
    ...algorithmFields,
    status: z.literal("partial"),
    limitations: z.array(z.string().min(1)).min(1),
  }),
]);

export type DirectoryRootDigest = z.infer<typeof directoryRootDigestSchema>;

const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

const LENGTH_BYTES = 8;

const writeLength = (bytes: Buffer, offset: number, value: number): void => {
  bytes.writeBigUInt64BE(BigInt(value), offset);
};

const u64 = (value: number): Buffer => {
  const bytes = Buffer.alloc(LENGTH_BYTES);
  writeLength(bytes, 0, value);
  return bytes;
};

const HEADER = Buffer.concat([
  Buffer.from(DIRECTORY_TREE_DIGEST_ALGORITHM, "utf8"),
  Buffer.of(0),
]);

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const HEX = /^(?:[a-f0-9]{2})*$/u;

const memberPathBytes = (path: string): Buffer => {
  const bytes = Buffer.from(path, "utf8");
  if (
    bytes.toString("utf8") !== path ||
    path.length === 0 ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  )
    throw new TypeError(
      `Directory tree member path is not an exact relative path: ${JSON.stringify(path)}`,
    );
  return bytes;
};

const encodeRecord = (
  record: DirectoryTreeRecord,
): { readonly path: Buffer; readonly bytes: Buffer } => {
  const path = memberPathBytes(record.path);
  const symlink = record.kind === "symlink";
  let payloadHex: string | undefined;
  if (record.kind === "file") {
    if (!SHA256_HEX.test(record.sha256))
      throw new TypeError("Directory tree file digest is not a SHA-256");
    payloadHex = record.sha256;
  } else if (symlink) {
    if (!HEX.test(record.targetHex))
      throw new TypeError("Directory tree symlink target is not hex");
    payloadHex = record.targetHex;
  }

  const payloadLength = (payloadHex?.length ?? 0) / 2;
  const pathOffset = 1 + LENGTH_BYTES;
  const pathEnd = pathOffset + path.length;
  const payloadOffset = pathEnd + (symlink ? LENGTH_BYTES : 0);
  const bytes = Buffer.alloc(payloadOffset + payloadLength);
  bytes[0] = KIND_TAGS[record.kind];
  writeLength(bytes, 1, path.length);
  path.copy(bytes, pathOffset);
  if (symlink) writeLength(bytes, pathEnd, payloadLength);
  if (payloadHex !== undefined)
    bytes.write(payloadHex, payloadOffset, payloadLength, "hex");
  return { path, bytes };
};

export const directoryTreeDigest = (
  records: readonly DirectoryTreeRecord[],
): string => {
  const encoded = records
    .map(encodeRecord)
    .sort(
      (left, right) =>
        Buffer.compare(left.path, right.path) ||
        Buffer.compare(left.bytes, right.bytes),
    );
  const hash = createHash("sha256");
  hash.update(HEADER);
  hash.update(u32(DIRECTORY_TREE_DIGEST_VERSION));
  hash.update(u64(encoded.length));
  for (const { bytes } of encoded) hash.update(bytes);
  return hash.digest("hex");
};

export class DirectoryTreeDigestBuilder {
  readonly #records: DirectoryTreeRecord[] = [];
  readonly #limitations = new Set<string>();

  add(record: DirectoryTreeRecord): void {
    this.#records.push(record);
  }

  incomplete(limitation: string): void {
    this.#limitations.add(limitation);
  }

  finish(): DirectoryRootDigest {
    if (this.#limitations.size > 0)
      return {
        algorithm: DIRECTORY_TREE_DIGEST_ALGORITHM,
        version: DIRECTORY_TREE_DIGEST_VERSION,
        status: "partial",
        limitations: [...this.#limitations],
      };
    return {
      algorithm: DIRECTORY_TREE_DIGEST_ALGORITHM,
      version: DIRECTORY_TREE_DIGEST_VERSION,
      status: "complete",
      sha256: directoryTreeDigest(this.#records),
      member_count: this.#records.length,
    };
  }
}
