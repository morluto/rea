import { formatBinaryGuid } from "../binaryGuid.js";
import { BinaryReader } from "../binaryContainer.js";

export const SHELL_LINK_HEADER_BYTES = 76;
export const SHELL_LINK_CLSID = "00021401-0000-0000-C000-000000000046";

export const formatWindowsGuid = (
  reader: BinaryReader,
  offset: number,
): string => formatBinaryGuid(reader, offset).toUpperCase();

const SHELL_LINK_SIGNATURE = Buffer.from(
  "4c0000000114020000000000c000000000000046",
  "hex",
);

export const hasWindowsShortcutHeader = (
  prefix: Buffer,
  fileSize: number,
): boolean => {
  const length = Math.min(fileSize, SHELL_LINK_SIGNATURE.length);
  return (
    length > 0 &&
    prefix.length >= length &&
    prefix.subarray(0, length).equals(SHELL_LINK_SIGNATURE.subarray(0, length))
  );
};
