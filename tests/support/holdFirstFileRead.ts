import { stat } from "node:fs/promises";

import { phaseGate } from "./lifecycleHarness.js";
import { interceptFileHandles } from "./interceptFileHandles.js";

export const holdFirstFileRead = async (path: string) => {
  const identity = await stat(path);
  let totalReadBytes = 0;
  let readCount = 0;
  const firstRead = phaseGate();
  interceptFileHandles("read", async ({ handle, args, run }) => {
    const current = await handle.stat();
    const isTarget =
      current.dev === identity.dev && current.ino === identity.ino;
    const result = await run(...args);
    if (!isTarget) return result;
    totalReadBytes += result.bytesRead;
    readCount += 1;
    if (readCount === 1) await firstRead.hold();
    return result;
  });
  return {
    reached: firstRead.reached,
    release: () => firstRead.release(),
    get readCount() {
      return readCount;
    },
    get totalReadBytes() {
      return totalReadBytes;
    },
  };
};
