import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";

export const spawnNodeScript = (
  spawn: Parameters<typeof spawnOwnedProviderProcess>[0],
  script: string,
) =>
  spawnOwnedProviderProcess({
    ...spawn,
    command: process.execPath,
    arguments: ["-e", script],
  });
