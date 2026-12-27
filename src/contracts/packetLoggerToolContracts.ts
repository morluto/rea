import { z } from "zod";
import {
  packetLoggerCompleteDeliveryShape,
  packetLoggerSummaryDeliveryShape,
} from "../domain/analysisView/packetLoggerView.js";
import { packetLoggerSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/packetLoggerSummarySchema.js";
import { packetLoggerSchema } from "../domain/packetLogger/packetLogger.js";
import { inspectPacketLoggerInputSchema } from "../domain/packetLogger/packetLoggerQuery.js";
import { presentRootDiscriminator } from "../domain/schemaAnnotations.js";
import { analysisDetailOutputSchemaOf } from "./analysisDetail.js";
import type { ToolContract } from "./toolContractTypes.js";
import { evidenceEffects, toolContractMetadata } from "./toolEffects.js";

export const inspectPacketLoggerRequestSchema = presentRootDiscriminator(
  z.discriminatedUnion("detail", [
    inspectPacketLoggerInputSchema.extend(packetLoggerCompleteDeliveryShape),
    inspectPacketLoggerInputSchema.extend(packetLoggerSummaryDeliveryShape),
  ]),
  "detail",
);

export const PACKETLOGGER_TOOL_CONTRACTS = [
  {
    name: "inspect_packetlogger",
    cli: true,
    ...toolContractMetadata("inspect_packetlogger", evidenceEffects),
    kind: "application",
    description:
      "Inspect a saved Apple PacketLogger (.pklg) Bluetooth capture offline on macOS, Linux, or Windows without TShark or live Bluetooth access. Decodes big-endian and little-endian PacketLogger records (such as bluetoothd-hci-latest.pklg from iOS sysdiagnose or macOS PacketLogger) into HCI commands/events, LE advertising reports, ACL connections, L2CAP channels, BLE ATT operations, correlated GATT service/characteristic/descriptor discovery tables, and per-handle ATT traffic summaries. Encrypted link-layer, DTLS, and application payloads are never decrypted, and continuation ACL fragments are flagged without reassembling multi-packet L2CAP PDUs. Filter the paged records with connection_handle, attribute_handle, or att_only while keeping capture-wide summaries intact. Set max_att_payload_bytes (up to 1 MiB) to extract hex ATT attribute values on the listed page; omit it to return byte offsets and lengths only. Omitted detail uses the agent result budget; detail complete returns the full page inline; detail summary retains complete Evidence and returns top connections, ATT handle routes, advertised devices, and coverage through inspect_analysis_view. File allowance is 64 MiB and up to max_records (20000) matching records are listed per call from offset; continue with page.next_offset.",
    inputSchema: inspectPacketLoggerRequestSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      packetLoggerSchema,
      packetLoggerSummaryViewResultSchema,
    ),
    examples: [
      {
        title:
          "Summarize BLE GATT discovery and ATT handle traffic in a saved .pklg capture",
        input: { path: "/artifacts/bluetoothd-hci-latest.pklg" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
