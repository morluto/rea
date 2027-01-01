export const detachText = (value: string): string =>
  Buffer.from(value, "utf16le").toString("utf16le");
