import { it } from "vitest";
import { toolSetupRemediation } from "../../../src/domain/toolSetupRemediation.js";

import { expectConfigurationRefusal, serveCli } from "./cliServeHarness.js";

const tsharkSetup = toolSetupRemediation(
  "tshark",
  "Supply Wireshark 4.x tshark and capinfos",
);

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
  );
  expectConfigurationRefusal(result, "through absolute REA_TSHARK_COMMAND");
  expectConfigurationRefusal(result, tsharkSetup);
});

it("names a relative tool selection as configuration to fix", async () => {
  const result = await serveCli(["inspect-pcap-client", "--json"], {
    REA_TSHARK_COMMAND: "tshark",
  });
  expectConfigurationRefusal(
    result,
    "REA_TSHARK_COMMAND must be an absolute path to the tshark binary",
  );
  expectConfigurationRefusal(result, tsharkSetup);
});
