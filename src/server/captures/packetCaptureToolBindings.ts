import type { PacketCaptureService } from "../../application/captures/PacketCaptureService.js";
import type { PcapAnalysisService } from "../../application/ProviderOperationServices.js";
import {
  contractServiceBindings,
  type ContractToolBindings,
} from "../contractToolBindings.js";

export const bindPacketCaptureTools = (
  service: PacketCaptureService,
): ContractToolBindings => ({
  inspect_packet_capture: {
    admission: "application",
    run: (input, options) => service.inspect(input, options),
  },
  inspect_packet_fields: {
    admission: "sdk",
    run: (input, options) => service.inspectFields(input, options),
  },
});

export const bindPcapAnalysisTools = (
  service: PcapAnalysisService,
): ContractToolBindings => ({
  ...contractServiceBindings(service, ["inspect_pcap_client"]),
  inspect_pcap_capture: {
    admission: "application",
    summary: (input, options) =>
      service.execute("inspect_pcap_capture", input, options),
  },
});
