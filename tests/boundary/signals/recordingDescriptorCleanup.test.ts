import type { FileHandle } from "node:fs/promises";
import { it, vi } from "vitest";
import { SigrokRecordingProvider } from "../../../src/signals/SigrokRecordingProvider.js";
import { SignalRecordingService } from "../../../src/application/signals/SignalRecordingService.js";
import {
  DESCRIPTOR_CLEANUP_MEMBERS,
  runCliToolDescriptorCleanupScenario,
} from "../../fixtures/cliToolDescriptorCleanup.js";

const cleanup = vi.hoisted(() => ({
  path: "",
  denied: false,
  handles: [] as FileHandle[],
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs/promises")>();
  const { withDescriptorCloseFailure } =
    await import("../../fixtures/descriptorCloseFailure.js");
  return withDescriptorCloseFailure(filesystem, cleanup);
});

it.runIf(process.platform === "linux").each(DESCRIPTOR_CLEANUP_MEMBERS)(
  "retains failed %s descriptors and retries them before further acquisition and shutdown",
  async (member) => {
    await runCliToolDescriptorCleanupScenario({
      cleanup,
      member,
      tempPrefix: "rea-signal-descriptor-",
      recordingFileName: "recording.vcd",
      commandFileName: "sigrok.mjs",
      commandSource: `if(!process.argv.includes('--'))console.log(process.argv.includes('--help')?' --as --fsize --cpu --core':'limiter from util-linux 2.39.3');else if(process.argv.includes('--version'))console.log('sigrok-cli 0.7.2\\nlibsigrokdecode 0.5.3');else console.log('10-20 uart-1: 42');`,
      commandEnvKey: "REA_SIGROK_COMMAND",
      limiterEnvKey: "REA_SIGROK_PRLIMIT_COMMAND",
      primaryOperation: "decode_signal_recording",
      discoveryOperation: "inspect_signal_decoders",
      createFixture: ({ env, spawn, createRuntimeRoot, recordingPath }) => {
        const provider = new SigrokRecordingProvider(
          env,
          spawn,
          createRuntimeRoot,
        );
        const service = new SignalRecordingService(provider);
        return {
          close: () => provider.close(),
          runPrimary: (options) =>
            service.decode({ path: recordingPath, decoders: "uart" }, options),
          runDiscovery: () => service.inspectDecoders({ query: "uart" }),
        };
      },
    });
  },
);
