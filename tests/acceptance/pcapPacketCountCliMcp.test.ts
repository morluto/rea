import { expect } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  pcapStubEnvironment,
  writeStubTools,
} from "../fixtures/pcap/pcapTestTools.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest.skipIf(process.platform !== "linux")(
  "preserves contradictory packet counts through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pcap-count-mismatch-");
    const path = join(root, "capture.pcap");
    await writeFile(path, Buffer.from("pcap-fixture-bytes"));
    const { tshark, capinfos } = await writeStubTools(root, {
      tsharkJson: "[]",
      capinfosText:
        "File type: pcap\nFile encapsulation: Ethernet\nNumber of packets: 1\n",
    });
    const environment = pcapStubEnvironment(root, { tshark, capinfos });
    const response = await cli.run({
      arguments: ["inspect-pcap-capture", path, "--json"],
      environment,
    });
    expect(response.exitCode, response.stdout).toBe(1);
    expect(response.json).toMatchObject({
      code: "unreadable_output",
      details: {
        diagnostics: {
          reason: "packet_count_mismatch",
          capinfos_packet_count: 1,
          tshark_packet_count: 0,
        },
      },
    });
    const { client, call } = await connectLocalToolsMcp(environment);
    try {
      const reply = await call("inspect_pcap_capture", { path });
      expect(reply.isError).toBe(true);
      const text = reply.content.find((item) => item.type === "text");
      if (text?.type !== "text") throw new Error("Missing MCP error text");
      expect(JSON.parse(text.text)).toEqual({ error: response.json });
    } finally {
      await client.close();
    }
  },
);
