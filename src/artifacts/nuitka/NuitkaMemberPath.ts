import {
  safeNuitkaLogicalPath,
  splitNuitkaPath,
} from "../../domain/nuitka/NuitkaNameCodec.js";

export { safeNuitkaLogicalPath, splitNuitkaPath };

export const deriveParentDirectories = (
  memberPaths: readonly string[],
  declaredDirectoryPaths: readonly string[] = [],
): readonly string[] => {
  const declared = new Set(declaredDirectoryPaths);
  const derived = new Set<string>();
  for (const memberPath of memberPaths) {
    const segments = memberPath.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      const directory = segments.slice(0, depth).join("/");
      if (!declared.has(directory)) derived.add(directory);
    }
  }
  return [...derived].sort();
};
