import type { UefiAnalysisPort } from "../ports/uefi/UefiAnalysisPort.js";
import { UefiAnalysisProvider } from "../uefi/UefiAnalysisProvider.js";

export const createUefiAnalysisProvider = (): UefiAnalysisPort =>
  new UefiAnalysisProvider();
