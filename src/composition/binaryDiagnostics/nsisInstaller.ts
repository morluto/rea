import { NsisInstallerService } from "../../application/binaryDiagnostics/NsisInstallerService.js";
import { NsisInstallerProvider } from "../../native/pe/NsisInstallerProvider.js";

/** Portable NSIS installer inspection with no engine and no installer execution. */
export const createNsisInstallerService = (): NsisInstallerService =>
  new NsisInstallerService(new NsisInstallerProvider());
