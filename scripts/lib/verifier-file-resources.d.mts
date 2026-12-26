import type { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";
import type { RetainedResourceScope } from "../../src/ports/AnalysisProvider.js";

export function withVerifierResourceOwner<T>(
  operation: (owner: RetainedResourceScope) => Promise<T>,
): Promise<T>;

export function hashVerifierFile(
  path: string,
  resources: Pick<ArtifactResourceScope, "retain">,
): Promise<{ readonly bytes: number; readonly sha256: string }>;
