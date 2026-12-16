import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  FirmwareRegisterBitfieldsReport,
  InspectFirmwareRegisterBitfieldsInput,
} from "../../domain/firmware/firmwareRegisterBitfields.js";
import type { Result } from "../../domain/result.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";

/** Port for universal Micro-IR MMIO bitfield, RMW, and status-polling decoding. */
export interface FirmwareRegisterBitfieldsPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectFirmwareRegisterBitfieldsInput,
    options?: ExecutionOptions,
  ): Promise<Result<FirmwareRegisterBitfieldsReport, AnalysisError>>;
}
