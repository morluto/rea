import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  FirmwareMmioReport,
  InspectFirmwareMmioInput,
} from "../../domain/firmware/firmwareMmio.js";
import type { Result } from "../../domain/result.js";

/** Port for read-only static firmware MMIO access disassembly. */
export interface FirmwareMmioPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectFirmwareMmioInput,
    options?: ExecutionOptions,
  ): Promise<Result<FirmwareMmioReport, AnalysisError>>;
}
