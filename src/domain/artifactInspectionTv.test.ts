import { describe, expect, it } from "vitest";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../contracts/artifactComparisonExample.js";
import { artifactInventoryResultSchema } from "./artifactGraph.js";
import { createArtifactInspection } from "./artifactInspection.js";
import { createEvidence } from "./evidence.js";

const probes = (
  format: "zip" | "ar" | "deb",
  path: string,
  kind: "file" | "directory" = "file",
) => {
  const example = ARTIFACT_COMPARISON_EXAMPLE.left;
  const inventory = artifactInventoryResultSchema.parse(
    example.normalized_result,
  );
  inventory.manifest.root_format = format;
  inventory.occurrences = [
    inventory.occurrences[0]!,
    { ...inventory.occurrences[0]!, logical_path: path, entry_kind: kind },
  ];
  const evidence = createEvidence(
    { path: "fixture", sha256: inventory.manifest.root_sha256, format },
    example.provider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventory,
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
  return createArtifactInspection(evidence).next_probes.map(
    ({ operation }) => operation,
  );
};

describe("TV package probes", () => {
  it("suggests Tizen only for a root config.xml file in ZIP", () => {
    expect(probes("zip", "config.xml")).toContain("inspect_tizen_package");
    expect(probes("zip", "nested/config.xml")).not.toContain(
      "inspect_tizen_package",
    );
    expect(probes("zip", "config.xml", "directory")).not.toContain(
      "inspect_tizen_package",
    );
  });
  it("preserves Debian inspection alongside webOS inspection", () => {
    expect(probes("deb", "data.tar.gz")).toContain("inspect_deb_package");
  });
  it("suggests webOS for ar and deb containers", () => {
    expect(probes("ar", "data.tar.gz")).toContain("inspect_webos_package");
    expect(probes("deb", "data.tar.gz")).toContain("inspect_webos_package");
    expect(probes("zip", "appinfo.json")).not.toContain(
      "inspect_webos_package",
    );
  });
});
