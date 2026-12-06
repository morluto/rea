/**
 * Safe artifact-layer entry point for Nuitka member path generation.
 * The codec lives in the domain layer; readers use
 * this module to map member names to logical paths and to derive parent
 * directory occurrences, since KAX/KAY and TOC carry no directory records.
 */
import {
  safeNuitkaLogicalPath,
  splitNuitkaPath,
} from "../../domain/nuitka/NuitkaNameCodec.js";

export { safeNuitkaLogicalPath, splitNuitkaPath };

/**
 * Parent directory paths that do not appear as declared members. Order is
 * deterministic (sorted, deduplicated) so callers generate occurrences in
 * stable sequence with `entry_kind="directory"` and a derived-directory
 * limitation attached.
 */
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
