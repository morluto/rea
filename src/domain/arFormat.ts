import { z } from "zod";

export const AR_MAGIC = Buffer.from("!<arch>\n", "ascii");
const THIN_MAGIC = Buffer.from("!<thin>\n", "ascii");
export const AR_HEADER_BYTES = 60;

export const arArchiveKind = (
  prefix: Uint8Array,
): "regular" | "thin" | undefined => {
  if (prefix.length < AR_MAGIC.length) return undefined;
  if (AR_MAGIC.every((byte, index) => prefix[index] === byte)) return "regular";
  if (THIN_MAGIC.every((byte, index) => prefix[index] === byte)) return "thin";
  return undefined;
};

const numberField = (text: string, radix: 8 | 10): number | null => {
  const pattern = radix === 8 ? /^[0-7]+$/u : /^\d+$/u;
  return pattern.test(text) ? Number.parseInt(text, radix) : null;
};

export const readArHeader = (header: Buffer) => {
  if (
    header.length !== AR_HEADER_BYTES ||
    header[58] !== 0x60 ||
    header[59] !== 0x0a
  )
    return undefined;
  const field = (start: number, end: number): string =>
    header.toString("latin1", start, end).trim();
  const size = numberField(field(48, 58), 10);
  if (size === null) return undefined;
  return {
    name: field(0, 16),
    size,
    mtime: numberField(field(16, 28), 10),
    uid: numberField(field(28, 34), 10),
    gid: numberField(field(34, 40), 10),
    mode: numberField(field(40, 48), 8),
  };
};

export const arMetadataSchema = z.strictObject({
  kind: z.literal("ar"),
  archive_kind: z.enum(["regular", "thin"]),
  symbol_tables: z.int().nonnegative(),
});

export const arEntryMetadataSchema = z.strictObject({
  kind: z.literal("ar-entry"),
  source_path: z.string(),
  header_offset: z.int().nonnegative(),
  member_bytes: z.int().nonnegative(),
  mode: z.int().nonnegative().nullable(),
  uid: z.int().nonnegative().nullable(),
  gid: z.int().nonnegative().nullable(),
  mtime: z.int().nonnegative().nullable(),
  external: z.boolean(),
});

export type ArMetadata = z.infer<typeof arMetadataSchema>;
