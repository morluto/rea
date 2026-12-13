export const AR_MAGIC = Buffer.from("!<arch>\n", "ascii");

const field = (value: string, width: number): string =>
  value.slice(0, width).padEnd(width, " ");

export const arMemberHeader = (
  name: string,
  size: number,
  raw = false,
): Buffer => {
  const header = Buffer.alloc(60, 0x20);
  header.write(field(raw || name.endsWith("/") ? name : `${name}/`, 16), 0);
  header.write(field("0", 12), 16);
  header.write(field("0", 6), 28);
  header.write(field("0", 6), 34);
  header.write(field("100644", 8), 40);
  header.write(field(String(size), 10), 48);
  header[58] = 0x60;
  header[59] = 0x0a;
  return header;
};

export type ArMemberSpec = {
  readonly name: string;
  readonly data: Uint8Array;
  /** Store the name as a BSD `#1/N` extended name ahead of the payload. */
  readonly bsdName?: boolean;
};

/** Regular ar archive with members padded to even byte boundaries. */
export const arArchive = (members: readonly ArMemberSpec[]): Buffer => {
  const parts: Buffer[] = [AR_MAGIC];
  for (const member of members) {
    const name = Buffer.from(member.name, "ascii");
    const data =
      member.bsdName === true
        ? Buffer.concat([name, Buffer.from(member.data)])
        : Buffer.from(member.data);
    parts.push(
      member.bsdName === true
        ? arMemberHeader(`#1/${String(name.length)}`, data.length, true)
        : arMemberHeader(member.name, data.length),
      data,
    );
    if (data.length % 2 === 1) parts.push(Buffer.from("\n", "ascii"));
  }
  return Buffer.concat(parts);
};
