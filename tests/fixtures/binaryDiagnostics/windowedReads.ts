import { open, stat } from "node:fs/promises";

export const windowedReads = (maximum = Infinity) => {
  const requests: { position: number; length: number }[] = [];
  let shortRead = false;
  const openFile: typeof open = async (...args) => {
    const file = await open(...args);
    const read = file.read.bind(file);
    Object.defineProperty(file, "read", {
      value: async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) => {
        requests.push({ position, length });
        const result = await read(
          buffer,
          offset,
          Math.min(length, maximum),
          position,
        );
        if (result.bytesRead > 0 && result.bytesRead < length) shortRead = true;
        return result;
      },
    });
    return file;
  };
  return {
    files: { stat, open: openFile },
    requests,
    hadShortRead: () => shortRead,
  };
};
