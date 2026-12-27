import { JvmDebugMetadataService } from "../application/java/JvmDebugMetadataService.js";

export const createJvmDebugMetadataService = (
  environment?: Readonly<NodeJS.ProcessEnv>,
): JvmDebugMetadataService => new JvmDebugMetadataService(environment);
