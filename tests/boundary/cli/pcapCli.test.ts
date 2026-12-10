import { expect, it } from "vitest";

import { PCAP_TOOL_REMEDIATION } from "../../../src/pcap/PcapConfiguration.js";
import { expectConfigurationRefusal, serveCli } from "./cliServeHarness.js";

it.each([
  ["inspect-pcap-client"],
  ["inspect-pcap-capture", "/nonexistent/capture.pcap"],
  // The CLI resolves a relative capture against its working directory.
  ["inspect-pcap-capture", "nonexistent/capture.pcap"],
])("%s names the missing Wireshark tool to configure", async (...argv) => {
  const result = await serveCli([...argv, "--json"], {
    REA_TSHARK_COMMAND: "/nonexistent/tshark",
    REA_CAPINFOS_COMMAND: "/nonexistent/capinfos",
  });
  // Only Linux and Windows bound capture decoding natively; elsewhere the host
  // is refused before any tool setting is read, so no setting is named.
  if (
    argv[0] === "inspect-pcap-capture" &&
    !["linux", "win32"].includes(process.platform)
  ) {
    expectConfigurationRefusal(
      result,
      "Packet summaries require an enforceable native memory bound",
      "Run packet-capture summaries on Linux",
    );
    expect(result.stdout).not.toContain("REA_TSHARK_COMMAND");
    return;
  }
  expectConfigurationRefusal(
    result,
    "The selected tshark executable /nonexistent/tshark could not be found",
    PCAP_TOOL_REMEDIATION,
  );
  expectConfigurationRefusal(
    result,
    "The selected tshark executable /nonexistent/tshark could not be found",
    "through absolute REA_TSHARK_COMMAND",
  );
});

it("names a relative tool selection as configuration to fix", async () => {
  const result = await serveCli(["inspect-pcap-client", "--json"], {
    REA_TSHARK_COMMAND: "tshark",
  });
  expectConfigurationRefusal(
    result,
    "REA_TSHARK_COMMAND must be an absolute path to the tshark binary",
    PCAP_TOOL_REMEDIATION,
  );
});
