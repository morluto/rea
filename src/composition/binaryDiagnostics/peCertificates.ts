import { PeCertificatesService } from "../../application/binaryDiagnostics/PeCertificatesService.js";
import { PeCertificatesProvider } from "../../native/pe/PeCertificatesProvider.js";

export const createPeCertificatesService = (): PeCertificatesService =>
  new PeCertificatesService(new PeCertificatesProvider());
