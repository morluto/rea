import type { OwnedMcpStdioTransport } from "../../src/process/OwnedMcpStdioTransport.js";
import type { OwnedProviderProcessSpawnOptions } from "../../src/process/ProviderProcess.js";

export function createOwnedMcpStdioTransport(
  options: Omit<OwnedProviderProcessSpawnOptions, "runId" | "stdin">,
  settings?: Pick<OwnedMcpStdioTransport["settings"], "onStderr"> & {
    /** Share the compiled module graph with verifiers that require the build. */
    readonly built?: boolean;
  },
): Promise<OwnedMcpStdioTransport>;
