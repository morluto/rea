import { createEvidence } from "../domain/evidence.js";
import { artifactInventoryResultSchema } from "../domain/artifactGraph.js";
import { rootArtifactInventoryExample } from "./rootArtifactInventoryExample.js";

const provider = {
  id: "rea-artifact-graph",
  name: "REA safe artifact graph provider",
  version: "1",
} as const;

const inventoryExample = (
  path: string,
  format: "apk" | "ipa" | "directory" | "hap",
  digit: string,
) => {
  const sha = digit.repeat(64);
  const result = artifactInventoryResultSchema.parse(
    rootArtifactInventoryExample(sha, format),
  );

  const evidence = createEvidence(
    { path, sha256: result.manifest.root_sha256, format },
    provider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result,
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
  return { inventory_evidence: [evidence] };
};

/** Catalog example for Android application inventory projection. */
export const ANDROID_APPLICATION_GRAPH_EXAMPLE = inventoryExample(
  "Fixture.apk",
  "apk",
  "a",
);

/** Catalog example for Apple application inventory projection. */
export const APPLE_APPLICATION_GRAPH_EXAMPLE = inventoryExample(
  "Fixture.ipa",
  "ipa",
  "b",
);

/** Catalog example for a macOS application bundle inventoried as a directory. */
export const MACOS_APPLICATION_GRAPH_EXAMPLE = inventoryExample(
  "Fixture.app",
  "directory",
  "c",
);

/** Catalog example for HarmonyOS application inventory projection. */
export const HARMONY_APPLICATION_GRAPH_EXAMPLE = inventoryExample(
  "Fixture.hap",
  "hap",
  "d",
);
