import { isPathWithinRoot } from "../domain/localPath.js";
import { canonicalCallerPath } from "./canonicalCallerPath.js";

const activeInputs = new Set<{ readonly directory: string }>();

export const withCacheOutsideInput = async <T>(
  directory: string,
  run: () => Promise<T>,
): Promise<T> => {
  const input = { directory };
  activeInputs.add(input);
  try {
    return await run();
  } finally {
    activeInputs.delete(input);
  }
};

export const permitsCacheDirectory = async (
  directory: string,
): Promise<boolean> => {
  if (activeInputs.size === 0) return true;
  const resolved = await canonicalCallerPath(directory);
  for (const input of activeInputs) {
    const root = await canonicalCallerPath(input.directory);
    if (isPathWithinRoot(root, resolved)) return false;
  }
  return true;
};
