import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  ElectronPageInspection,
  ElectronTargetList,
  InspectElectronPageInput,
  ListElectronTargetsInput,
} from "../../domain/javascript/electronObservation.js";
import type { Result } from "../../domain/result.js";

export interface ElectronObservationPort {
  close?(): Promise<void>;
  identity(): ProviderIdentity;
  listTargets(
    input: ListElectronTargetsInput,
    options?: ExecutionOptions,
  ): Promise<Result<ElectronTargetList, AnalysisError>>;
  inspectPage(
    input: InspectElectronPageInput,
    options?: ExecutionOptions,
  ): Promise<Result<ElectronPageInspection, AnalysisError>>;
}
