import { cpioAligned, CPIO_TRAILER_NAME } from "./cpioFormat.js";

export type CpioRecordSpec = {
  readonly name: string;
  readonly mode: number;
  readonly data?: Uint8Array | string;
  readonly ino?: number;
  readonly nlink?: number;
  readonly mtime?: number;
  readonly devMajor?: number;
  readonly devMinor?: number;
  readonly rdevMajor?: number;
  readonly rdevMinor?: number;
  readonly check?: number;
  /** Store the name bytes exactly, without the terminating NUL added. */
  readonly rawName?: Uint8Array;
  readonly magic?: "070701" | "070702";
};

export const CPIO_MODES = {
  file: 0o100644,
  executable: 0o100755,
  directory: 0o040755,
  symlink: 0o120777,
  characterDevice: 0o020600,
  fifo: 0o010644,
} as const;

const hex = (value: number): string =>
  value.toString(16).toUpperCase().padStart(8, "0");

/** One newc record: header, NUL-terminated name and data, each padded to 4 bytes. */
export const cpioRecord = (spec: CpioRecordSpec): Buffer => {
  const data =
    typeof spec.data === "string"
      ? Buffer.from(spec.data, "utf8")
      : Buffer.from(spec.data ?? []);
  const name =
    spec.rawName === undefined
      ? Buffer.concat([Buffer.from(spec.name, "utf8"), Buffer.of(0)])
      : Buffer.from(spec.rawName);
  const header = Buffer.from(
    (spec.magic ?? "070701") +
      [
        spec.ino ?? 0,
        spec.mode,
        0,
        0,
        spec.nlink ?? 1,
        spec.mtime ?? 0,
        data.length,
        spec.devMajor ?? 0,
        spec.devMinor ?? 0,
        spec.rdevMajor ?? 0,
        spec.rdevMinor ?? 0,
        name.length,
        spec.check ?? 0,
      ]
        .map(hex)
        .join(""),
    "latin1",
  );
  const nameEnd = header.length + name.length;
  return Buffer.concat([
    header,
    name,
    Buffer.alloc(cpioAligned(nameEnd) - nameEnd),
    data,
    Buffer.alloc(cpioAligned(data.length) - data.length),
  ]);
};

/** The `TRAILER!!!` record that ends an archive. */
export const cpioTrailer = (): Buffer =>
  cpioRecord({ name: CPIO_TRAILER_NAME, mode: 0 });

/** A newc archive of the given records, ended by a trailer and padded to `blockBytes`. */
export const cpioArchive = (
  records: readonly CpioRecordSpec[],
  blockBytes = 512,
): Buffer => {
  const body = Buffer.concat([...records.map(cpioRecord), cpioTrailer()]);
  const padding = (blockBytes - (body.length % blockBytes)) % blockBytes;
  return Buffer.concat([body, Buffer.alloc(padding)]);
};
