export type AnalysisDatabaseEngine = "ida" | "hopper";

export const hasIdaDatabaseSignature = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x49 &&
  bytes[1] === 0x44 &&
  bytes[2] === 0x41 &&
  (bytes[3] === 0x31 || bytes[3] === 0x32);
