import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { createInspectionResources } from "../../../fixtures/inspectionResources.js";

import { parseBinaryTarget } from "../../../../src/application/BinaryTargetResolver.js";
import {
  ARM_ELF_HEADER,
  elf,
  fat,
  thinMach,
} from "../../../../src/domain/binaryTarget.fixture.js";
import type { BinaryTarget } from "../../../../src/domain/binaryTargetTypes.js";
import {
  hopperLoaderArgsForTarget,
  resolveHopperAnalysisProfile,
} from "../../../../src/hopper/HopperAnalysisProfile.js";
import { HOPPER_PROVIDER_IDENTITY } from "../../../../src/hopper/HopperProviderMetadata.js";
import { rawLoadAtEntry } from "../../../../src/domain/rawBinary.fixture.js";
import { hopperProducerIdentity } from "../../../../src/hopper/HopperBridgeSources.js";
import { packagedSourcesDigest } from "../../../../src/filesystem/ProducerIdentity.js";
import { PRODUCT_IDENTITY } from "../../../../src/identity.js";

let inspectionResources = createInspectionResources();
let directory: string | undefined;

afterEach(async () => {
  await inspectionResources.close();
  inspectionResources = createInspectionResources();
  if (directory !== undefined)
    await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("Hopper analysis profiles", () => {
  it("does not map DOS MZ to the 32-bit Hopper loader", () => {
    expect(hopperLoaderArgsForTarget(target("dos-mz", "x86"))).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        operation: "resolve_analysis_profile",
      },
    });
  });

  it("does not map caller-supplied raw binaries onto a Hopper loader", () => {
    expect(
      hopperLoaderArgsForTarget({
        path: "/tmp/ecu.bin",
        sha256: "a".repeat(64),
        kind: "executable",
        format: "raw-binary",
        architecture: "arm",
        availableArchitectures: ["arm"],
        rawLoad: rawLoadAtEntry("0x8000000"),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        operation: "resolve_analysis_profile",
      },
    });
  });

  it.each([
    [target("elf", "x86_64"), ["-l", "ELF", "--intel-64"]],
    [target("pe", "x86"), ["-l", "WinPE", "--intel-32"]],
  ] as const)("derives complete non-interactive options", (input, expected) => {
    expect(hopperLoaderArgsForTarget(input)).toEqual({
      ok: true,
      value: expected,
    });
    expect("loaderArgs" in input).toBe(false);
  });

  it("refuses a profile when the selected launcher cannot be fingerprinted", async () => {
    const resolved = await resolveHopperAnalysisProfile(
      target("elf", "x86_64"),
      {
        launcherPath: "/missing/hopper",
        loaderArgsOverride: [],
        provider: HOPPER_PROVIDER_IDENTITY,
        resourceScope: inspectionResources.owner,
      },
    );
    expect(resolved).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        operation: "resolve_analysis_profile",
        diagnostics: {
          launcher_path: "/missing/hopper",
          system_code: "ENOENT",
        },
      },
    });
  });

  it.each([
    { override: [], source: "derived", arguments: ["-l", "ELF", "--intel-64"] },
    {
      override: ["-l", "Custom Loader", "--intel-64"],
      source: "configured_override",
      arguments: ["-l", "Custom Loader", "--intel-64"],
    },
  ])(
    "commits effective loader arguments from $source in the profile",
    async (scenario) => {
      directory = await createTestTempDirectory("rea-hopper-profile-loader-");
      const launcherPath = join(directory, "hopper");
      await writeFile(launcherPath, "Hopper build");
      const resolved = await resolveHopperAnalysisProfile(
        target("elf", "x86_64"),
        {
          launcherPath,
          loaderArgsOverride: scenario.override,
          provider: HOPPER_PROVIDER_IDENTITY,
          resourceScope: inspectionResources.owner,
        },
      );
      expect(resolved).toMatchObject({
        ok: true,
        value: {
          profile: {
            parameters: {
              producer: hopperProducerIdentity(),
              loader: {
                source: scenario.source,
                arguments: scenario.arguments,
              },
            },
          },
        },
      });
    },
  );

  it("commits the REA release and packaged bridge script it runs", async () => {
    directory = await createTestTempDirectory("rea-hopper-profile-producer-");
    const launcherPath = join(directory, "hopper");
    await writeFile(launcherPath, "Hopper build");
    const resolved = await resolveHopperAnalysisProfile(
      target("elf", "x86_64"),
      {
        launcherPath,
        loaderArgsOverride: [],
        provider: HOPPER_PROVIDER_IDENTITY,
        resourceScope: inspectionResources.owner,
      },
    );
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value.profile?.parameters.producer).toEqual({
      rea_version: PRODUCT_IDENTITY.packageVersion,
      sources_sha256: packagedSourcesDigest(
        new URL("../../../../bridge/", import.meta.url),
        ["hopper_bridge.py"],
      ),
    });
  });

  it("stops launcher hashing when profile resolution is cancelled", async () => {
    directory = await createTestTempDirectory("rea-hopper-profile-cancel-");
    const launcher = join(directory, "hopper");
    await writeFile(launcher, "Hopper build");
    const controller = new AbortController();
    const resolving = resolveHopperAnalysisProfile(target("elf", "x86_64"), {
      launcherPath: launcher,
      loaderArgsOverride: [],
      provider: HOPPER_PROVIDER_IDENTITY,
      resourceScope: inspectionResources.owner,
      signal: controller.signal,
    });

    controller.abort();

    await expect(resolving).resolves.toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", operation: "open_binary" },
    });
  });
});

it.each(["thin", "fat32"] as const)(
  "derives macho_container %s from admitted target metadata with loader overrides without re-opening target.path",
  async (admitted) => {
    const root = await createTestTempDirectory("rea-hopper-profile-magic-");
    const path = join(root, "selected.macho");
    const launcherPath = join(root, "hopper");
    const arm64 = 0x0100000c;
    const thin = thinMach(0xfeedfacf, arm64);
    thin.writeUInt32BE(2, 12); // MH_EXECUTE
    const inputs = { thin, fat32: fat([arm64]) };
    await writeFile(path, inputs[admitted]);
    await writeFile(launcherPath, "Hopper fixture");
    const selected = await parseBinaryTarget(path, {
      hostArchitecture: "arm64",
    });
    if (!selected.ok) throw selected.error;
    // Remove the target file after admission to prove override resolution does not re-open it.
    await rm(path);
    const options = {
      launcherPath,
      loaderArgsOverride: ["-l", "Custom Loader"],
      provider: HOPPER_PROVIDER_IDENTITY,
      resourceScope: inspectionResources.owner,
    };
    const resolved = await resolveHopperAnalysisProfile(
      selected.value,
      options,
    );
    expect(resolved).toMatchObject({
      ok: true,
      value: {
        profile: {
          parameters: {
            macho_container: admitted,
            loader: {
              source: "configured_override",
              arguments: options.loaderArgsOverride,
            },
          },
        },
      },
    });
  },
);

const target = (
  format: "mach-o" | "elf" | "pe" | "dos-mz",
  architecture: "x86" | "x86_64" | "arm" | "arm64",
): BinaryTarget => {
  const identity = {
    path: "/tmp/fixture",
    sha256: "a".repeat(64),
    kind: "executable",
  } as const;
  if (format === "pe")
    return {
      ...identity,
      format,
      architecture,
      availableArchitectures: [architecture],
      executableRole: "application",
      managed: false,
    };
  if (format !== "elf")
    return {
      ...identity,
      format,
      architecture,
      availableArchitectures: [architecture],
    };
  return architecture === "arm"
    ? {
        ...identity,
        format,
        architecture,
        availableArchitectures: [architecture],
        arm: ARM_ELF_HEADER,
      }
    : {
        ...identity,
        format,
        architecture,
        availableArchitectures: [architecture],
      };
};
