import { minimalElfImage } from "./nativeHeaders.js";
import { createTestTempFile } from "./temporaryDirectory.js";

export const createSessionExecutable = () =>
  createTestTempFile("rea-session-", "target.elf", minimalElfImage());
