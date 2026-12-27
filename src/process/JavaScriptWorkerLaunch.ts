import { fileURLToPath } from "node:url";
import type { OwnedProviderProcessSpawnOptions } from "./ProviderProcess.js";

export const javaScriptWorkerLaunch = ({
  entry,
  heapMb,
  memoryLimitBytes,
  runId,
  signal,
}: {
  readonly entry: string;
  readonly heapMb: number;
  readonly memoryLimitBytes: number | null;
  readonly runId: string;
  readonly signal: AbortSignal;
}): Omit<OwnedProviderProcessSpawnOptions, "cwd"> => {
  const hostEnvironment: NodeJS.ProcessEnv = {
    ...process.env,
    UV_THREADPOOL_SIZE: "1",
  };
  delete hostEnvironment.NODE_OPTIONS;
  return {
    command: process.execPath,
    arguments: [
      `--max-old-space-size=${String(heapMb)}`,
      "--max-semi-space-size=8",
      "--v8-pool-size=1",
      "--expose-gc",
      "--stack_size=2048",
      fileURLToPath(entry),
    ],
    runId,
    hostEnvironment,
    stdin: "pipe",
    signal,
    ...(memoryLimitBytes === null ? {} : { memoryLimitBytes }),
  };
};
