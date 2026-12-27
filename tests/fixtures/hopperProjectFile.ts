import { createTestTempFile } from "./temporaryDirectory.js";

export const createStubHopperProject = (prefix: string): Promise<string> =>
  createTestTempFile(prefix, "fixture.hop", "fixture");
