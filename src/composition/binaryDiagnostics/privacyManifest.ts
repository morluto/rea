import { PrivacyManifestService } from "../../application/binaryDiagnostics/PrivacyManifestService.js";
import { withArtifactInventoryMembersInScope } from "../../artifacts/inventory/ArtifactInventory.js";
import { PrivacyManifestProvider } from "../../native/apple/PrivacyManifestProvider.js";

export const createPrivacyManifestService = (): PrivacyManifestService =>
  new PrivacyManifestService(
    new PrivacyManifestProvider(withArtifactInventoryMembersInScope),
  );
