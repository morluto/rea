import { posix } from "node:path";

export const createSyntheticUrlRoot = (reference: string) => {
  const depth = reference.split(/[\\/]/u).length + 1;
  const root = `/${"source/".repeat(depth)}`;
  return {
    root,
    relativePath(
      resolvedPath: string,
      resolveAlternative: (root: string) => string | null,
    ): string | null {
      const alternativeRoot = `/${"anchor/".repeat(depth)}`;
      const alternativePath = resolveAlternative(alternativeRoot);
      if (alternativePath === null) return null;
      const primary = posix.relative(root, resolvedPath);
      const alternative = posix.relative(alternativeRoot, alternativePath);
      return parentPrefixLength(alternative) > parentPrefixLength(primary)
        ? alternative
        : primary;
    },
  };
};

const parentPrefixLength = (path: string): number =>
  /^(?:\.\.\/)*(?:\.\.$)?/u.exec(path)?.[0].length ?? 0;
