import { stat } from "node:fs/promises";
import { interceptFileHandles } from "./interceptFileHandles.js";

export const failFileReadAfterAbort = async (
  path: string,
  controller: AbortController,
  abortReason: unknown,
  physicalCause: unknown,
): Promise<void> => {
  const identity = await stat(path);
  let failed = false;
  interceptFileHandles("read", async ({ handle, args, run }) => {
    const current = await handle.stat();
    if (
      !failed &&
      current.dev === identity.dev &&
      current.ino === identity.ino
    ) {
      failed = true;
      controller.abort(abortReason);
      throw physicalCause;
    }
    return run(...args);
  });
};
