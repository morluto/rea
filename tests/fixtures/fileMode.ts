import { chmod, writeFile } from "node:fs/promises";

export const writeFileWithMode = async (
  path: string,
  data: string | Uint8Array,
  mode: number,
): Promise<void> => {
  await writeFile(path, data);
  await chmod(path, mode);
};
