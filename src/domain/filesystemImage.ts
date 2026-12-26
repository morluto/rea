import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

export type FilesystemNodeType =
  | "fifo"
  | "character-device"
  | "directory"
  | "block-device"
  | "file"
  | "symlink"
  | "socket";

const NODE_TYPES: Readonly<Record<number, FilesystemNodeType>> = {
  0x1: "fifo",
  0x2: "character-device",
  0x4: "directory",
  0x6: "block-device",
  0x8: "file",
  0xa: "symlink",
  0xc: "socket",
};

export const filesystemNodeType = (
  mode: number,
): FilesystemNodeType | undefined => NODE_TYPES[mode >>> 12];

export interface FilesystemImageNode {
  readonly number: number;
  readonly offset: number;
  readonly type: FilesystemNodeType;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly links: number;
  readonly modified: number;
  readonly encrypted: boolean;
}

export interface FilesystemImageRecord {
  readonly inode: number;
  readonly name: Buffer;
}

export interface FilesystemImageSource {
  readonly fileSize: number;
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly chargeMapping: (bytes: number) => void;
}

export const filesystemFeatureNames = (
  bits: number,
  names: readonly (string | null)[],
  group: string,
): { readonly known: string[]; readonly unknown: string[] } => {
  const known: string[] = [];
  const unknown: string[] = [];
  for (let bit = 0; bit < 32; bit += 1) {
    if (((bits >>> bit) & 1) === 0) continue;
    const name = names[bit];
    if (typeof name === "string") known.push(name);
    else unknown.push(`${group}-bit-${String(bit)}`);
  }
  return { known, unknown };
};

export const paddedFilesystemText = (bytes: Buffer): string | null => {
  const end = bytes.indexOf(0);
  return decodeUtf8PreservingBomOrNull(
    end < 0 ? bytes : bytes.subarray(0, end),
  );
};

export const filesystemUuid = (bytes: Buffer): string =>
  bytes
    .toString("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5");
