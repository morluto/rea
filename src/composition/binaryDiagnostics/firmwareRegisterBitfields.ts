import { FirmwareRegisterBitfieldsService } from "../../application/binaryDiagnostics/FirmwareRegisterBitfieldsService.js";
import { FirmwareRegisterBitfieldsProvider } from "../../firmware/registerBitfields/FirmwareRegisterBitfieldsProvider.js";
import type { FirmwareRegisterBitfieldsPort } from "../../ports/binaryDiagnostics/FirmwareRegisterBitfieldsPort.js";

export interface FirmwareRegisterBitfieldsCompositionOptions {
  readonly firmwareRegisterBitfieldsProvider?: FirmwareRegisterBitfieldsPort;
}

export const createFirmwareRegisterBitfieldsService = (
  options: FirmwareRegisterBitfieldsCompositionOptions = {},
): FirmwareRegisterBitfieldsService =>
  new FirmwareRegisterBitfieldsService(
    options.firmwareRegisterBitfieldsProvider ??
      new FirmwareRegisterBitfieldsProvider(),
  );
