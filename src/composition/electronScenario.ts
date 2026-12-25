import type { ElectronActiveObservationPort } from "../ports/javascript/ElectronActiveObservationPort.js";
import { PlaywrightElectronActiveProvider } from "../browser/PlaywrightElectronActiveProvider.js";

export const createElectronScenarioProvider = (
  environment: Readonly<Record<string, string | undefined>>,
): ElectronActiveObservationPort =>
  new PlaywrightElectronActiveProvider(environment);
