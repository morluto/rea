import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { runtimeAsarHeaderAdmission } from "../config/runtimeAnalysisSettings.js";
import type { ElectronObservationPort } from "../ports/javascript/ElectronObservationPort.js";
import { CdpElectronProvider } from "../browser/CdpElectronProvider.js";

export const createElectronObservationProvider = (
  environment: Readonly<Record<string, string | undefined>>,
  settings?: AnalysisSettingsReader,
): ElectronObservationPort =>
  new CdpElectronProvider(runtimeAsarHeaderAdmission(environment, settings));
