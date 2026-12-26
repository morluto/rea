import { join } from "node:path";
import { it } from "vitest";
import { inspectConfiguredPcapStubs } from "../../fixtures/pcap/inspectConfiguredPcapStubs.js";

it.runIf(process.platform === "win32")(
  "inspects both tools through Windows stubs",
  () => {
    const root = join(import.meta.dirname, "../../fixtures/pcap");
    return inspectConfiguredPcapStubs(
      join(root, "tshark-stub.cmd"),
      join(root, "capinfos-stub.cmd"),
    );
  },
);
