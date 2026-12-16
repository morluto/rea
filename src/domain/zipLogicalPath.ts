/** Logical ZIP path with unified separators and without a leading `./`. */
export const zipLogicalPath = (name: string): string =>
  name.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
