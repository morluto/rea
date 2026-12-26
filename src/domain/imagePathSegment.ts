import { win32 } from "node:path";

import { logicalPathNfc } from "./artifactIdentity.js";
import { hasControlCharacter } from "./controlCharacter.js";

const isUnsafeSegment = (name: string): boolean =>
  name.length === 0 ||
  name === "." ||
  name === ".." ||
  name.includes("/") ||
  name.includes("\\") ||
  hasControlCharacter(name);

export const imagePathSegment = (
  name: string,
  index: number,
  used: Set<string>,
  rootDirectory = false,
): { readonly segment: string; readonly renamed: boolean } => {
  const renamed =
    isUnsafeSegment(name) || (rootDirectory && win32.isAbsolute(`${name}/`));
  const base = renamed ? `entry-${String(index)}` : logicalPathNfc(name);
  let unique = used.has(base) ? `${base}-${String(index)}` : base;
  let extra = 2;
  while (used.has(unique)) {
    unique = `${base}-${String(index)}-${String(extra)}`;
    extra += 1;
  }
  used.add(unique);
  return { segment: unique, renamed };
};
