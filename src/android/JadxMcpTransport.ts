import {
  OwnedMcpStdioTransport,
  type OwnedMcpLauncher,
} from "../process/OwnedMcpStdioTransport.js";
import type { OwnedProviderProcessSpawnOptions } from "../process/ProviderProcess.js";

export type JadxLauncher = OwnedMcpLauncher;

export class JadxMcpTransport extends OwnedMcpStdioTransport {
  constructor(
    options: Omit<OwnedProviderProcessSpawnOptions, "runId" | "stdin">,
    launcher?: JadxLauncher,
  ) {
    super(
      options,
      {
        provider: "jadx",
        label: "JADX",
        gracefulInputCloseMs: 2_000,
        maxFrameBytes: 8 * 1024 * 1024,
        maxOperationBytes: 32 * 1024 * 1024,
        notifyOnExit: true,
      },
      launcher,
    );
  }
}
