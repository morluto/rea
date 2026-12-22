import { javaScriptRuntime } from "../domain/runtimeVersion.js";

const MIB = 1024 * 1024;

const BUN_WORKER_RUNTIME_RESERVE_BYTES = 512 * MIB;

export interface JavaScriptWorkerHost {
  readonly platform: NodeJS.Platform;
  readonly versions: {
    readonly node: string;
    readonly bun?: string | undefined;
  };
}

export const javaScriptWorkerNeedsJobMemoryLimit = (
  host: JavaScriptWorkerHost = process,
): boolean =>
  host.platform === "win32" && javaScriptRuntime(host.versions).id === "bun";

export const javaScriptWorkerMemoryLimitBytes = (
  heapBudgetMiB: number,
  host: JavaScriptWorkerHost = process,
): number | null =>
  javaScriptWorkerNeedsJobMemoryLimit(host)
    ? heapBudgetMiB * MIB + BUN_WORKER_RUNTIME_RESERVE_BYTES
    : null;
