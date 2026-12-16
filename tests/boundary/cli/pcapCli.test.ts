import { it } from "vitest";

import { PCAP_TOOL_REMEDIATION } from "../../../src/pcap/PcapConfiguration.js";
import { expectConfigurationRefusal, serveCli } from "./cliServeHarness.js";

// distinct-adapter: CLI checks configuration refusals for missing or relative Wireshark tools. MCP checks advertised pcap schemas plus inline evidence and Evidence bundle records through an injected provider.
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
