import { TextReader, type ZipWriter } from "@zip.js/zip.js";

export const addText = async (
  writer: ZipWriter<Uint8Array>,
  name: string,
  text: string,
): Promise<void> => {
  await writer.add(name, new TextReader(text), { level: 0 });
};
