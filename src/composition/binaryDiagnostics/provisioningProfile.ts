import { ProvisioningProfileService } from "../../application/binaryDiagnostics/ProvisioningProfileService.js";
import { ProvisioningProfileProvider } from "../../native/apple/ProvisioningProfileProvider.js";

export const createProvisioningProfileService =
  (): ProvisioningProfileService =>
    new ProvisioningProfileService(new ProvisioningProfileProvider());
