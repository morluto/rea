import {
  ArchiveInput,
  archiveReader,
  BETHESDA_ARCHIVE_FORMAT,
  type BethesdaArchiveLayout,
  type BethesdaArchiveLimits,
  type BethesdaArchiveSource,
} from "./bethesdaArchiveLayout.js";
import { isBa2Type, parseBa2 } from "./bethesdaBa2.js";
import { BSA_HEADER_BYTES, parseBsa } from "./bethesdaBsa.js";
import { malformedInput } from "./parseFailure.js";

const MAGIC_BYTES = 4;
const BSA_MAGIC = "BSA\0";
const BA2_MAGIC = "BTDX";

const magicOf = (prefix: Buffer): string =>
  prefix.toString("latin1", 0, MAGIC_BYTES);

export const hasBethesdaArchiveHeader = (
  prefix: Buffer,
  fileSize: number,
): boolean => {
  const magic = magicOf(prefix);
  if (magic === BSA_MAGIC)
    return (
      fileSize < 12 ||
      (prefix.length >= 12 && archiveReader(prefix).u32(8) === BSA_HEADER_BYTES)
    );
  if (magic === BA2_MAGIC)
    return (
      fileSize < 12 ||
      (prefix.length >= 12 && isBa2Type(prefix.toString("latin1", 8, 12)))
    );
  return false;
};

export const parseBethesdaArchive = async (
  fileSize: number,
  source: BethesdaArchiveSource,
  limits: BethesdaArchiveLimits = {},
): Promise<BethesdaArchiveLayout> => {
  const archive = new ArchiveInput(fileSize, source, limits);
  const magic = magicOf(await source.read(0, Math.min(fileSize, MAGIC_BYTES)));
  if (magic === BSA_MAGIC) return parseBsa(archive);
  if (magic === BA2_MAGIC) return parseBa2(archive);
  throw malformedInput(
    BETHESDA_ARCHIVE_FORMAT,
    "File does not start with a BSA or BA2 signature",
    { offset: 0, field: "magic" },
  );
};
