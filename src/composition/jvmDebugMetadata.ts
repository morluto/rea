import { JvmDebugMetadataService } from "../application/java/JvmDebugMetadataService.js";

export const createJvmDebugMetadataService = (): JvmDebugMetadataService =>
  new JvmDebugMetadataService();
