import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  FirmwareHardwareFootprintReport,
  InspectFirmwareHardwareFootprintInput,
} from "../../domain/firmware/firmwareHardwareFootprint.js";
import type { Result } from "../../domain/result.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";

export interface FirmwareHardwareFootprintPort {
  readonly identity: ProviderIdentity;
  inspect(
    input: InspectFirmwareHardwareFootprintInput,
    options?: ExecutionOptions,
  ): Promise<Result<FirmwareHardwareFootprintReport, AnalysisError>>;
  close?(): Promise<void>;
}
