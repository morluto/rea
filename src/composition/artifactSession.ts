import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import type { ArtifactPathInspectionDependencies } from "../application/artifacts/ArtifactPathInspection.js";
import type { BinarySession } from "../application/binary/BinarySession.js";
import { AnalysisProviderRegistry } from "../application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../application/binary/BinarySessionComposition.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { createBundleResourceFactory } from "./bundleResources.js";

export const createArtifactBinarySession = (
  selectedEnvironment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  settings?: AnalysisSettingsReader,
): Promise<BinarySession> =>
  import("../artifacts/ArtifactProvider.js").then(({ ArtifactProvider }) =>
    composeBinarySession(
      new AnalysisProviderRegistry([]),
      [
        new ArtifactProvider(
          snapshotEnvironment(selectedEnvironment, platform),
          platform,
          settings,
        ),
      ],
      createBundleResourceFactory(
        snapshotEnvironment(selectedEnvironment, platform),
        platform,
      ),
    ),
  );

export const createArtifactPathInspection = (
  selectedEnvironment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  settings?: AnalysisSettingsReader,
): ArtifactPathInspectionDependencies => ({
  inspectArtifactDirectory: async (
    path,
    parameters,
    options,
    retained,
    inventoryOnly,
  ) => {
    const { ArtifactProvider } =
      await import("../artifacts/ArtifactProvider.js");
    return new ArtifactProvider(
      snapshotEnvironment(selectedEnvironment, platform),
      platform,
      settings,
    ).inspectDirectory(path, parameters, options, retained, inventoryOnly);
  },
  createArtifactBinarySession: () =>
    createArtifactBinarySession(selectedEnvironment, platform, settings),
});
