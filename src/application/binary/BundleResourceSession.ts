import type {
  AnalysisClient,
  CapabilityDescriptor,
} from "../../ports/AnalysisProvider.js";
import { AnalysisCapabilityUnavailableError } from "../../domain/analysisErrorCore.js";
import { analysisErrorWithCloseRejections } from "../../domain/analysisErrorCleanup.js";
import { AnalysisCleanupRelease } from "../../domain/analysisCleanupRelease.js";
import { err, ok } from "../../domain/result.js";
import type { ResolvedAppBundleResourceRoot } from "../../domain/apple/bundleResourceRoot.js";
import { closeAnalysisClient } from "../../providers/AnalysisClientCleanup.js";
import {
  BUNDLE_NATIVE_RESOURCE_OPERATIONS,
  BUNDLE_RESOURCE_OPERATIONS,
} from "../../ports/BundleResourceOperations.js";

export interface BundleResourceClientFactory {
  createClient(
    root: ResolvedAppBundleResourceRoot,
  ): BundleResourceClientBinding | Promise<BundleResourceClientBinding>;
}

export interface BundleResourceClientBinding {
  readonly client: AnalysisClient;
  readonly capabilities: readonly CapabilityDescriptor[];
}

export interface ActiveBundleResourceSession {
  readonly root: ResolvedAppBundleResourceRoot;
  readonly client: AnalysisClient;
  readonly capabilities: readonly CapabilityDescriptor[];
  readonly runId: string;
}

const bindBundleResourceClose = (
  client: AnalysisClient,
): AnalysisClient["close"] => {
  const release = new AnalysisCleanupRelease();
  return async (options) => {
    if (release.cleanupReleased) return ok(null);
    const result = await closeAnalysisClient(
      client,
      "bundle-resources",
      options,
      release,
    );
    if (result.ok) release.confirm();
    return result;
  };
};

export const combineBundleResourceClients = (
  artifactClient: AnalysisClient,
  nativeClient: AnalysisClient,
): AnalysisClient => {
  const closeArtifact = bindBundleResourceClose(artifactClient);
  const closeNative = bindBundleResourceClose(nativeClient);
  return {
    execute: (operation, parameters, options) => {
      if (operation === "health")
        return artifactClient.execute(operation, parameters, options);
      if (!BUNDLE_RESOURCE_OPERATIONS.has(operation))
        return Promise.resolve(
          err(
            new AnalysisCapabilityUnavailableError(
              "bundle-resources",
              operation,
              "This session provides read-only app resource inspection only.",
            ),
          ),
        );
      return BUNDLE_NATIVE_RESOURCE_OPERATIONS.has(operation)
        ? nativeClient.execute(operation, parameters, options)
        : artifactClient.execute(operation, parameters, options);
    },
    close: async (options) => {
      const [artifact, native] = await Promise.all([
        closeArtifact(options),
        closeNative(options),
      ]);
      if (!artifact.ok && !native.ok) {
        return err(
          analysisErrorWithCloseRejections(
            artifact.error,
            native.error,
            "close_binary",
          ),
        );
      }
      if (!artifact.ok) return artifact;
      if (!native.ok) return native;
      return ok(null);
    },
  };
};
