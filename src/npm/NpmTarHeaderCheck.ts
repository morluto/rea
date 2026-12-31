import type {
  TarEntryReading,
  TarWalkObserver,
} from "../artifacts/tar/TarWalk.js";
import { npmInstalledPath } from "../domain/npm/npmInstallPaths.js";
import { TAR_TYPEFLAG_OFFSET, tarPaddedSize } from "../domain/tarFormat.js";

const PREFIX_OFFSET = 345;
const FULL_PREFIX_MARK_OFFSET = 475;
const CHECKSUM_OFFSET = 148;
const NUMBER_FIELDS = [
  [100, 8],
  [108, 8],
  [116, 8],
  [124, 12],
  [136, 12],
] as const;
const USTAR_DEVICE_FIELDS = [
  [329, 8],
  [337, 8],
] as const;
const USTAR_TIME_FIELDS = [
  [476, 12],
  [488, 12],
] as const;

const FILE_TYPES = new Set(["", "0", "7"]);
const LINK_TYPES = new Set(["1", "2"]);
const PAX_TYPES = new Set(["g", "x"]);
const LONG_NAME_TYPES = new Set(["L", "N"]);
const OVERRIDABLE_TYPES = new Set([
  ...FILE_TYPES,
  ...LINK_TYPES,
  "3",
  "4",
  "5",
  "6",
  "D",
]);

const STANDARD_PAX_KEYS = new Set([
  "atime",
  "charset",
  "comment",
  "ctime",
  "dev",
  "gid",
  "gname",
  "hdrcharset",
  "ino",
  "linkpath",
  "mtime",
  "nlink",
  "path",
  "size",
  "uid",
  "uname",
]);

interface PaxOverrides {
  readonly path?: string;
  readonly size?: number;
  readonly setsEntryState?: true;
}

interface NpmEntry {
  readonly path: string;
  readonly isFile: boolean;
  readonly bodyBytes: number;
}

const beforeNul = (text: string): string => text.replace(/\0.*/u, "");

const text = (header: Buffer, offset: number, length: number): string =>
  beforeNul(header.toString("utf8", offset, offset + length));

const isReadableNumber = (header: Buffer, offset: number, length: number) => {
  const first = header[offset]!;
  if ((first & 0x80) === 0) return true;
  if (first !== 0x80 && first !== 0xff) return false;
  const magnitude = BigInt(
    `0x${header.toString("hex", offset + 1, offset + length)}`,
  );
  const value =
    first === 0x80 ? magnitude : magnitude - (1n << BigInt((length - 1) * 8));
  return (
    value <= BigInt(Number.MAX_SAFE_INTEGER) &&
    value >= BigInt(Number.MIN_SAFE_INTEGER)
  );
};

const smallOrLargeNumber = (
  header: Buffer,
  offset: number,
  length: number,
): number =>
  header[offset] === 0x80
    ? Number(`0x${header.toString("hex", offset + 1, offset + length)}`)
    : Number.parseInt(text(header, offset, length).trim(), 8) || 0;

const unsignedChecksum = (header: Buffer): number => {
  let sum = 8 * 0x20;
  for (const [index, byte] of header.entries())
    if (index < CHECKSUM_OFFSET || index >= TAR_TYPEFLAG_OFFSET) sum += byte;
  return sum;
};

const npmPaxOverrides = (data: Buffer): PaxOverrides => {
  const overrides: { path?: string; size?: number; setsEntryState?: true } = {};
  for (const line of data.toString("utf8").replace(/\n$/u, "").split("\n")) {
    const length = Number.parseInt(line, 10);
    if (length !== Buffer.byteLength(line) + 1) continue;
    const record = line.slice(String(length).length + 1);
    const separator = record.indexOf("=");
    const key = record.slice(0, Math.max(separator, 0));
    const value = beforeNul(record.slice(separator + 1));
    if (key === "path") overrides.path = value;
    if (/^[a-z]+$/iu.test(key) && !STANDARD_PAX_KEYS.has(key))
      overrides.setsEntryState = true;
    if (key === "size" && Number(value) >= 0) overrides.size = Number(value);
  }
  return overrides;
};

const readNpmHeader = (
  header: Buffer,
  local: PaxOverrides,
  global: PaxOverrides,
): NpmEntry | undefined => {
  const type = text(header, TAR_TYPEFLAG_OFFSET, 1);
  const isUstar = header.toString("latin1", 257, 265) === "ustar\u000000";
  const hasFullPrefix = isUstar && header[FULL_PREFIX_MARK_OFFSET] !== 0;
  const numbers = [
    ...NUMBER_FIELDS,
    ...(isUstar ? USTAR_DEVICE_FIELDS : []),
    ...(isUstar && !hasFullPrefix ? USTAR_TIME_FIELDS : []),
  ];
  const isLink = LINK_TYPES.has(type);
  const hasLinkName = text(header, 157, 100) !== "";
  if (
    numbers.some(
      ([offset, length]) => !isReadableNumber(header, offset, length),
    ) ||
    smallOrLargeNumber(header, CHECKSUM_OFFSET, 12) !==
      unsignedChecksum(header) ||
    (isLink ? !hasLinkName : hasLinkName && !PAX_TYPES.has(type))
  )
    return undefined;
  const isOverridable = OVERRIDABLE_TYPES.has(type);
  const path = isOverridable ? local.path : undefined;
  const name = path ?? text(header, 0, 100);
  const prefix = isUstar
    ? text(header, PREFIX_OFFSET, hasFullPrefix ? 155 : 130)
    : "";
  const storedPath =
    prefix === "" && !hasFullPrefix ? name : `${prefix}/${name}`;
  if (storedPath === "") return undefined;
  const isDirectory =
    type === "5" || ((type === "0" || type === "") && name.endsWith("/"));
  const size = isOverridable ? (local.size ?? global.size) : undefined;
  return {
    path: path ?? storedPath,
    isFile: FILE_TYPES.has(type) && !isDirectory,
    bodyBytes: isDirectory ? 0 : (size ?? smallOrLargeNumber(header, 124, 12)),
  };
};

export class NpmTarHeaderCheck implements TarWalkObserver {
  #differences = 0;
  #extensionDiffers = false;
  #local: PaxOverrides = {};
  #global: PaxOverrides = {};

  constructor(private readonly admitEntry: () => void) {}

  get differences(): number {
    return this.#differences + Number(this.#extensionDiffers);
  }

  extension(header: Buffer, data: Buffer): void {
    const type = text(header, TAR_TYPEFLAG_OFFSET, 1);
    if (
      readNpmHeader(header, {}, {})?.bodyBytes !== data.length ||
      this.#local.size !== undefined ||
      this.#global.size !== undefined
    )
      this.#extensionDiffers = true;
    if (data.length === 0) return;
    if (LONG_NAME_TYPES.has(type))
      this.#local = { ...this.#local, path: beforeNul(data.toString("utf8")) };
    else if (type === "g")
      this.#global = { ...this.#global, ...npmPaxOverrides(data) };
    else if (type !== "K")
      this.#local = { ...this.#local, ...npmPaxOverrides(data) };
  }

  entry(header: Buffer, reading: TarEntryReading): void {
    this.admitEntry();
    const npm = readNpmHeader(header, this.#local, this.#global);
    if (
      this.#extensionDiffers ||
      npm === undefined ||
      LONG_NAME_TYPES.has(text(header, TAR_TYPEFLAG_OFFSET, 1)) ||
      this.#local.setsEntryState === true ||
      this.#global.setsEntryState === true ||
      (this.#local.size !== undefined && this.#global.size !== undefined) ||
      /^[0-9]+$/u.test(this.#local.path ?? "") ||
      npm.isFile !== reading.isFile ||
      tarPaddedSize(npm.bodyBytes) !== tarPaddedSize(reading.bodyBytes) ||
      (npm.isFile &&
        (npm.bodyBytes !== reading.bodyBytes ||
          npmInstalledPath(npm.path) !== npmInstalledPath(reading.name)))
    )
      this.#differences += 1;
    this.#extensionDiffers = false;
    this.#local = {};
  }
}
