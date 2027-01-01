import { vi } from "vitest";

import { SafeOutputTree } from "../../src/resources/SafeOutputTree.js";
import { SafeOutputTreeCreationFailure } from "../../src/resources/SafeOutputTreeCreationFailure.js";

export const failNextOutputTreeSetup = (beforeRetry?: () => Promise<void>) => {
  const createTree = SafeOutputTree.create.bind(SafeOutputTree);
  let cleanupAttempts = 0;
  const create = vi
    .spyOn(SafeOutputTree, "create")
    .mockImplementationOnce(async (outputRoot, platform) => {
      const tree = await createTree(outputRoot, platform);
      const rollbackTree = tree.rollback.bind(tree);
      vi.spyOn(tree, "rollback").mockImplementation(async () => {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1)
          throw new Error("injected first cleanup failure");
        if (beforeRetry !== undefined) await beforeRetry();
        return rollbackTree();
      });
      throw new SafeOutputTreeCreationFailure(
        new Error("injected post-acquisition setup failure"),
        tree,
      );
    });
  return {
    cleanupAttempts: () => cleanupAttempts,
    restore: () => create.mockRestore(),
  };
};
