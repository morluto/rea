export const WINDOWS_MINIDUMP_FORMAT = "windows-minidump";
export const WINDOWS_MINIDUMP_HEADER_BYTES = 32;

export const hasWindowsMinidumpSignature = (bytes: Uint8Array): boolean =>
  bytes[0] === 0x4d &&
  bytes[1] === 0x44 &&
  bytes[2] === 0x4d &&
  bytes[3] === 0x50;
