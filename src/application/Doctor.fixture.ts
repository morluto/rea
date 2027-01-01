import { PRODUCT_IDENTITY } from "../identity.js";
import { loadDefaultCatalogIdentity } from "../contracts/catalog/defaultCatalogIdentity.js";
import { ok } from "../domain/result.js";
import type { DoctorHost } from "./Doctor.js";

export const createDoctorHostFixture = (
  overrides: Partial<DoctorHost> = {},
): DoctorHost => ({
  platform: "darwin",
  homeDirectory: "/fixture/home",
  architecture: "x64",
  runtime: { id: "node", version: "24.22.1" },
  macosVersion: () => Promise.resolve("14.0"),
  linuxDistribution: () => Promise.resolve(undefined),
  inspectTarget: async (path) => {
    throw new Error(`Unexpected target check for ${path}`);
  },
  executable: (path) => Promise.resolve(path.includes("Hopper")),
  inspectLinuxHopper: () =>
    Promise.resolve(
      ok({
        sha256: "0".repeat(64),
        version: "fixture",
        primaryFingerprint: "0".repeat(40),
        signingFingerprint: "1".repeat(40),
        source: "signed_package_cache" as const,
      }),
    ),
  linuxDemoRuntimeCheck: () =>
    Promise.resolve({
      name: "hopper-demo-runtime",
      ok: true,
      classification: "healthy",
    }),
  brewHopperPath: () => Promise.resolve(undefined),
  manualHopperPaths: () => Promise.resolve([]),
  installedSkillIdentity: async () => {
    return {
      version: PRODUCT_IDENTITY.skillVersion,
      toolCount: (await loadDefaultCatalogIdentity()).counts.mcp_tools,
      canonical: true,
    };
  },
  ...overrides,
});

export const scopeChecksOf = <Check>(report: {
  readonly scope_checks?: readonly Check[];
}): readonly Check[] => {
  if (report.scope_checks === undefined)
    throw new Error("Expected an explicit-scope doctor report");
  return report.scope_checks;
};

export const ubuntu2404Distribution: DoctorHost["linuxDistribution"] = () =>
  Promise.resolve({
    id: "ubuntu",
    versionId: "24.04",
    packageFamily: "deb",
    hopperSetupSupported: true,
  });
