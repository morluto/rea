import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { expect, onTestFinished } from "vitest";
import { PcapProvider } from "../../../src/pcap/PcapProvider.js";

export const inspectConfiguredPcapStubs = async (
  tsharkStub: string,
  capinfosStub: string,
): Promise<void> => {
  const provider = new PcapProvider({
    environment: {
      REA_TSHARK_COMMAND: tsharkStub,
      REA_CAPINFOS_COMMAND: capinfosStub,
    },
  });
  onTestFinished(() => provider.close());
  const inspected = await provider.execute({
    operation: "inspect_pcap_client",
    input: {},
  });
  if (!inspected.ok) throw inspected.error;
  expect(inspected.value.result).toMatchObject({
    client: {
      tshark_source: "environment",
      tshark_version: expect.stringContaining("4.6.6") as unknown,
      tshark_resolved_path: await realpath(tsharkStub),
      tshark_sha256: createHash("sha256")
        .update(await readFile(tsharkStub))
        .digest("hex"),
      tshark_identity_status: "verified",
      capinfos_source: "environment",
      capinfos_version: expect.stringContaining("4.6.6") as unknown,
      capinfos_resolved_path: await realpath(capinfosStub),
      capinfos_sha256: createHash("sha256")
        .update(await readFile(capinfosStub))
        .digest("hex"),
      capinfos_identity_status: "verified",
    },
  });
};
