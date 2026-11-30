import { gzipSync } from "node:zlib";

import type { CpioDialect } from "../../domain/cpioFormat.js";

/** One member for {@link cpioArchive}, written from the cpio(5) layouts. */
export interface CpioFixtureMember {
  readonly name: string;
  readonly data?: Buffer | string;
  /** Whole `st_mode`; a regular 0644 file by default. */
  readonly mode?: number;
  readonly inode?: number;
  readonly nlink?: number;
  /** Declared size, when it should differ from the data length. */
  readonly size?: number;
  /** crc only: a declared checksum other than the data's sum. */
  readonly checksum?: number;
}

export const REGULAR = 0o100000;
export const DIRECTORY = 0o040000;
export const SYMLINK = 0o120000;
export const CHARACTER_DEVICE = 0o020000;
export const FIFO = 0o010000;

const hex = (value: number): string =>
  value.toString(16).toUpperCase().padStart(8, "0");
const octal = (value: number, width: number): string =>
  value.toString(8).padStart(width, "0");
const pad4 = (length: number): Buffer => Buffer.alloc((4 - (length % 4)) % 4);

const sum = (data: Buffer): number =>
  data.reduce((total, byte) => (total + byte) >>> 0, 0);

/** One member's header, name and data, padded as its dialect requires. */
export const cpioMember = (
  dialect: CpioDialect,
  member: CpioFixtureMember,
  index = 1,
): Buffer => {
  const data = Buffer.from(member.data ?? "");
  const name = Buffer.concat([Buffer.from(member.name, "utf8"), Buffer.of(0)]);
  const size = member.size ?? data.length;
  const mode = member.mode ?? REGULAR | 0o644;
  const inode = member.inode ?? index;
  const nlink = member.nlink ?? ((mode & 0o170000) === DIRECTORY ? 2 : 1);
  if (dialect === "odc") {
    const header = Buffer.from(
      "070707" +
        octal(0o777, 6) +
        octal(inode, 6) +
        octal(mode, 6) +
        octal(1000, 6) +
        octal(1000, 6) +
        octal(nlink, 6) +
        octal(0, 6) +
        octal(1_700_000_000, 11) +
        octal(name.length, 6) +
        octal(size, 11),
      "latin1",
    );
    return Buffer.concat([header, name, data]);
  }
  const header = Buffer.from(
    (dialect === "crc" ? "070702" : "070701") +
      [
        inode,
        mode,
        1000,
        1000,
        nlink,
        1_700_000_000,
        size,
        8,
        1,
        0,
        0,
        name.length,
        dialect === "crc" ? (member.checksum ?? sum(data)) : 0,
      ]
        .map(hex)
        .join(""),
    "latin1",
  );
  return Buffer.concat([
    header,
    name,
    pad4(header.length + name.length),
    data,
    pad4(data.length),
  ]);
};

/** The `TRAILER!!!` member that ends an archive. */
export const cpioTrailer = (dialect: CpioDialect): Buffer =>
  cpioMember(dialect, { name: "TRAILER!!!", mode: 0, nlink: 1, inode: 0 });

/**
 * A complete archive padded to 512-byte blocks, as GNU cpio writes it.
 * `pad: false` leaves the archive unpadded.
 */
export const cpioArchive = (
  members: readonly CpioFixtureMember[],
  dialect: CpioDialect = "newc",
  options: { readonly pad?: boolean } = {},
): Buffer => {
  const body = Buffer.concat([
    ...members.map((member, index) => cpioMember(dialect, member, index + 1)),
    cpioTrailer(dialect),
  ]);
  return options.pad === false
    ? body
    : Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
};

export const gzipCpioArchive = (
  members: readonly CpioFixtureMember[],
  dialect: CpioDialect = "newc",
): Buffer => gzipSync(cpioArchive(members, dialect));

/** A small root file system: the archive root, a directory, a program and a link. */
export const INITRAMFS_MEMBERS: readonly CpioFixtureMember[] = [
  { name: ".", mode: DIRECTORY | 0o755 },
  { name: "bin", mode: DIRECTORY | 0o755 },
  { name: "bin/busybox", data: "\u007fELF-not-really", mode: REGULAR | 0o755 },
  { name: "init", data: "#!/bin/sh\nexec /bin/sh\n", mode: REGULAR | 0o755 },
  { name: "bin/sh", data: "busybox", mode: SYMLINK | 0o777 },
  { name: "dev/console", mode: CHARACTER_DEVICE | 0o600 },
];

/** An early-microcode archive, as dracut prepends one before the root archive. */
export const MICROCODE_MEMBERS: readonly CpioFixtureMember[] = [
  { name: "kernel", mode: DIRECTORY | 0o755 },
  { name: "kernel/x86", mode: DIRECTORY | 0o755 },
  { name: "kernel/x86/microcode", mode: DIRECTORY | 0o755 },
  {
    name: "kernel/x86/microcode/GenuineIntel.bin",
    data: "microcode-not-really",
  },
];
