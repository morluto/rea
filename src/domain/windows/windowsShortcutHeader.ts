import { formatBinaryGuid } from "../binaryGuid.js";
import { BinaryReader } from "../binaryContainer.js";

/** MS-SHLLINK 2.1: ShellLinkHeader size and LinkCLSID. */
export const SHELL_LINK_HEADER_BYTES = 76;
export const SHELL_LINK_CLSID = "00021401-0000-0000-C000-000000000046";

/** Format a little-endian Windows GUID as its canonical uppercase text. */
export const formatWindowsGuid = (
  reader: BinaryReader,
  offset: number,
): string => formatBinaryGuid(reader, offset).toUpperCase();

/** Whether leading bytes declare a ShellLinkHeader: its size and LinkCLSID. */
export const hasWindowsShortcutHeader = (prefix: Buffer): boolean => {
  if (prefix.length < 20) return false;
  const reader = new BinaryReader(prefix, true, "windows-shortcut");
  return (
    reader.u32(0) === SHELL_LINK_HEADER_BYTES &&
    formatWindowsGuid(reader, 4) === SHELL_LINK_CLSID
  );
};
