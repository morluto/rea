import type { AppConfig } from "../config/types.js";
import type { parseConfig } from "../config/parseConfig.js";
import type { Logger } from "pino";
import type { BinarySession } from "./binary/BinarySession.js";
import type { ManagedBinarySessionPort } from "./binary/BinarySessionPort.js";
import type { InspectArtifactDirectory } from "../ports/artifacts/ArtifactDirectoryInspectionPort.js";

export interface DirectAnalysisDependencies {
  readonly readConfiguration: () => ReturnType<typeof parseConfig>;
  readonly createBinarySession: (
    config: AppConfig,
    logger: Logger,
  ) => BinarySession | Promise<BinarySession>;
  readonly createNativeDispatchBinarySession: (
    config: AppConfig,
    logger: Logger,
  ) => BinarySession | Promise<BinarySession>;
  readonly createArtifactBinarySession: () =>
    | BinarySession
    | Promise<BinarySession>;
  readonly inspectArtifactDirectory?: InspectArtifactDirectory;
  readonly createNativeBinarySession: () =>
    | BinarySession
    | Promise<BinarySession>;
  readonly createManagedBinarySession: () =>
    | ManagedBinarySessionPort
    | Promise<ManagedBinarySessionPort>;
}
