import type { FileHandle } from "node:fs/promises";
import { it, vi } from "vitest";
import { TsharkCaptureProvider } from "../../../src/captures/TsharkCaptureProvider.js";
import { PacketCaptureService } from "../../../src/application/captures/PacketCaptureService.js";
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
      tempPrefix: "rea-capture-descriptor-",
      recordingFileName: "recording.pcap",
      commandFileName: "tshark.mjs",
      // Limiter probes run without the prlimit `--` terminator.
      commandSource: `if(!process.argv.includes('--'))console.log(process.argv.includes('--help')?' --as --fsize --cpu --core':'limiter from util-linux 2.39.3');else if(process.argv.includes('--version'))console.log('TShark (Wireshark) 4.0.17');else console.log('[{"_source":{"layers":{"frame.number":["1"]}}}]');`,
      commandEnvKey: "REA_TSHARK_COMMAND",
      limiterEnvKey: "REA_TSHARK_PRLIMIT_COMMAND",
      primaryOperation: "inspect_packet_capture",
      discoveryOperation: "inspect_packet_fields",
      createFixture: ({ env, spawn, createRuntimeRoot, recordingPath }) => {
        const provider = new TsharkCaptureProvider(
          env,
          spawn,
          createRuntimeRoot,
        );
        const service = new PacketCaptureService(provider);
        return {
          close: () => provider.close(),
          runPrimary: () =>
            service.inspect({ path: recordingPath, fields: ["frame.number"] }),
          runDiscovery: () => service.inspectFields({ query: "usb" }),
        };
      },
    });
  },
);
