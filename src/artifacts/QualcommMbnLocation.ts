import { hasElfMagic } from "../domain/binaryContainer.js";
import {
  QUALCOMM_MBN_MAX_HEADER_BYTES,
  inspectQualcommMbnElf,
  inspectQualcommMbnImage,
  qualcommMbnElfTableSpan,
  qualcommMbnHashHeaderSpan,
  type QualcommMbnInspection,
} from "../domain/qualcommMbnImage.js";

const PREFIX_BYTES = Math.max(64, QUALCOMM_MBN_MAX_HEADER_BYTES);

type ReadRange = (offset: number, length: number) => Promise<Buffer>;

export const readQualcommMbnInspection = async (
  read: ReadRange,
  fileSize: number,
): Promise<QualcommMbnInspection> => {
  const prefix = await read(0, Math.min(fileSize, PREFIX_BYTES));
  if (!hasElfMagic(prefix)) return inspectQualcommMbnImage(prefix, fileSize);
  const tableSpan = qualcommMbnElfTableSpan(prefix, fileSize);
  if (tableSpan.kind !== "span") return tableSpan;
  const table = await read(tableSpan.offset, tableSpan.length);
  const hashSpan = qualcommMbnHashHeaderSpan(prefix, table, fileSize);
  if (hashSpan.kind !== "span") return hashSpan;
  return inspectQualcommMbnElf({
    prefix,
    table,
    hashHeader: await read(hashSpan.offset, hashSpan.length),
    hashOffset: hashSpan.offset,
    fileSize,
  });
};

export const locatesQualcommMbnHashSegment = async (
  read: ReadRange,
  fileSize: number,
): Promise<boolean> => {
  const inspection = await readQualcommMbnInspection(read, fileSize);
  return inspection.kind === "elf" && inspection.hashSegment !== null;
};
