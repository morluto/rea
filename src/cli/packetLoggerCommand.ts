import type { Logger } from "pino";

import { PACKETLOGGER_TOOL_CONTRACTS } from "../contracts/packetLoggerToolContracts.js";
import {
  PACKETLOGGER_OPERATION as operation,
  PACKETLOGGER_PROVIDER,
} from "../domain/packetLogger/packetLogger.js";
import { contractNamed, pathWithEvidence } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import {
  createArtifactInspectionService,
  deliverWithService,
} from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerPacketLoggerCommand = (
  cli: CliInstance,
  logger: Logger,
): void =>
  registerContractCommand(
    cli,
    logger,
    contractNamed(PACKETLOGGER_TOOL_CONTRACTS, operation),
    {
      description:
        "Inspect a saved Apple PacketLogger (.pklg) Bluetooth HCI/BLE ATT capture offline",
      ...pathWithEvidence,
      viewDelivery: { invalidJson: "view must be valid JSON" },
      fields: {
        path: { description: "Local Apple PacketLogger (.pklg) capture path" },
        format: {
          name: "captureFormat",
          description:
            "Input capture syntax: Apple PacketLogger (packetlogger)",
        },
      },
    },
    deliverWithService(createPacketLoggerService, PACKETLOGGER_PROVIDER.id),
  );

const createPacketLoggerService = () =>
  createArtifactInspectionService(
    PACKETLOGGER_PROVIDER,
    operation,
    async (input, resources, signal) => {
      const { inspectPacketLoggerEvidence } =
        await import("../application/packetLogger/PacketLoggerService.js");
      return inspectPacketLoggerEvidence(input, resources, { signal });
    },
  );
