import type { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";

export interface BridgeRuntimeRoots {
  runtimeRoot: PrivateRuntimeRoot | undefined;
  socketRoot?: PrivateRuntimeRoot | undefined;
}

const slots = ["runtimeRoot", "socketRoot"] as const;

export const bridgeRuntimePaths = (roots: BridgeRuntimeRoots) => {
  const paths: Partial<Record<keyof BridgeRuntimeRoots, string>> = {};
  for (const slot of slots) {
    const root = roots[slot];
    if (root !== undefined) paths[slot] = root.path;
  }
  return paths;
};

export const closeBridgeRuntimeRoots = async (roots: BridgeRuntimeRoots) => {
  const failures: { readonly path: string; readonly cause: unknown }[] = [];
  let firstCause: unknown;
  for (const slot of slots) {
    const root = roots[slot];
    if (root === undefined) continue;
    try {
      await root.close();
      roots[slot] = undefined;
    } catch (cause: unknown) {
      firstCause ??= cause;
      failures.push({ path: root.path, cause });
    }
  }
  return { failures, firstCause };
};
