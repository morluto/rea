import { AsyncLocalStorage } from "node:async_hooks";
import { isPathWithinRoot } from "../domain/localPath.js";
import { canonicalCallerPath } from "./canonicalCallerPath.js";

const inputs = new AsyncLocalStorage<readonly string[]>();

export const withCacheOutsideInput = <T>(
  canonicalInput: string,
  run: () => T,
): T => inputs.run([...(inputs.getStore() ?? []), canonicalInput], run);

export const permitsCacheDirectory = async (
  directory: string,
): Promise<boolean> => {
  const roots = inputs.getStore();
  if (roots === undefined) return true;
  const resolved = await canonicalCallerPath(directory);
  return !roots.some((root) => isPathWithinRoot(root, resolved));
};
