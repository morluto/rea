import { uint32BE } from "../../src/native/BinaryInteger.fixture.js";

export interface WxapkgMember {
  readonly path: string;
  readonly data: string | Buffer;
  readonly offset?: number;
  readonly size?: number;
}

interface WxapkgOptions {
  readonly firstMark?: number;
  readonly lastMark?: number;
  readonly info?: number;
  readonly declaredFileCount?: number;
  readonly declaredIndexLength?: number;
  readonly declaredDataLength?: number;
  readonly indexLengthIncludesFileCount?: boolean;
  readonly nameLength?: number;
  readonly tablePadding?: number;
  readonly aliasOffsets?: boolean;
  readonly magic?: Buffer;
  readonly truncate?: number;
}

const utf8 = (value: string): Buffer => Buffer.from(value, "utf8");

export const wxapkgEncryptedBytes = (): Buffer =>
  Buffer.concat([Buffer.from("V1MMWX", "latin1"), Buffer.alloc(64)]);

export const buildWxapkg = (
  members: readonly WxapkgMember[],
  options: WxapkgOptions = {},
): Buffer => {
  if (options.magic !== undefined)
    return Buffer.concat([
      options.magic,
      ...members.map(({ data }) =>
        typeof data === "string" ? utf8(data) : data,
      ),
    ]);
  const names = members.map(({ path }) => utf8(path));
  const rowBytes = names.reduce((sum, name) => sum + 12 + name.length, 0);
  const rowRegion = rowBytes + (options.tablePadding ?? 0);
  const indexLength =
    options.declaredIndexLength ??
    rowRegion + (options.indexLengthIncludesFileCount === true ? 4 : 0);
  const dataStart =
    options.declaredIndexLength !== undefined
      ? 18 + indexLength
      : 18 + rowRegion;
  let cursor = dataStart;
  const rows: Buffer[] = [];
  const payload: Buffer[] = [];
  let firstOffset: number | undefined;
  members.forEach((member, index) => {
    const name = names[index]!;
    const data =
      typeof member.data === "string" ? utf8(member.data) : member.data;
    const aliased =
      options.aliasOffsets === true && index > 0 && firstOffset !== undefined;
    const offset = aliased ? firstOffset! : (member.offset ?? cursor);
    const size = member.size ?? data.length;
    firstOffset ??= offset;
    rows.push(
      uint32BE(options.nameLength ?? name.length),
      name,
      uint32BE(offset),
      uint32BE(size),
    );
    if (!aliased) {
      payload.push(data);
      if (offset === cursor) cursor = offset + size;
    }
  });
  const dataLength =
    options.declaredDataLength ?? Math.max(0, cursor - dataStart);
  const header = Buffer.concat([
    Buffer.from([options.firstMark ?? 0xbe]),
    uint32BE(options.info ?? 0),
    uint32BE(indexLength),
    uint32BE(dataLength),
    Buffer.from([options.lastMark ?? 0xed]),
    uint32BE(options.declaredFileCount ?? members.length),
  ]);
  const table = Buffer.concat([
    ...rows,
    Buffer.alloc(options.tablePadding ?? 0),
  ]);
  let bytes = Buffer.concat([header, table, ...payload]);
  if (options.truncate !== undefined)
    bytes = bytes.subarray(0, options.truncate);
  return bytes;
};
