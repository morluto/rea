import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  RABIN2_ARTIFACT_OPERATIONS,
  rabin2InputSchema,
} from "../../../src/domain/reverseEngineering.js";
import {
  RABIN2_PROVIDER_IDENTITY,
  RABIN2_VERSION_PROBE,
  identifyRabin2,
  rabin2Command,
} from "../../../src/radare2/Rabin2Command.js";

const path = resolve("fixture.bin");

describe("rabin2 command construction", () => {
  it.each([
    ["file_info", "-Ij"],
    ["headers", "-Hj"],
    ["sections", "-Sj"],
    ["segments", "-SSj"],
    ["symbols", "-sj"],
    ["imports", "-ij"],
    ["exports", "-Ej"],
    ["relocations", "-Rj"],
    ["strings", "-zj"],
    ["classes", "-cj"],
    ["libraries", "-lj"],
    ["entrypoints", "-ej"],
    ["resources", "-uj"],
    ["sub_binaries", "-Aj"],
    ["version_info", "-Vj"],
    ["all", "-gj"],
  ] as const)("maps the %s operation to %s", (operation, flag) => {
    expect(rabin2Command({ path, operation })).toEqual([flag, path]);
  });

  it.each([
    ["rabin2 6.1.0 0 @ linux-arm-64", "6.1.0", "-Uj"],
    ["rabin2 6.0.0 +0 abi:110 @ darwin-arm_64", "6.0.0", "-Uj"],
    ["rabin2 6.1.8 +0 abi:110 @ darwin-arm_64", "6.1.8", "-Uj"],
    ["rabin2 6.2.0 0 @ linux-x86-64", "6.2.0", "-uj"],
    ["rabin2 6.2.6 +0 abi:174 @ darwin-arm_64", "6.2.6", "-uj"],
    ["rabin2 7.0.1 0 @ linux-arm-64", "7.0.1", "-uj"],
  ])(
    "selects the resources flag for the release in %j",
    (banner, version, flag) => {
      const identified = identifyRabin2(banner, ["-uj", path]);
      expect(identified?.arguments).toEqual([flag, path]);
      expect(identified?.identity).toEqual({
        id: "rabin2",
        name: "Rabin2",
        version,
      });
      expect(identified?.limitations).toEqual([
        `rabin2 ${version} lists resources with ${flag}; REA selected that flag from the executable's -v banner.`,
      ]);
    },
  );

  it.each([
    ["radare2 6.2.6 +0 abi:174 @ darwin-arm_64"],
    ["rabin2 6.2 @ linux-arm-64"],
    ["rabin2"],
    ["Usage: rabin2 [-AcdeEghHiIjlLMqrRsSUvVxzZ]"],
    [""],
  ])("identifies nothing from %j", (banner) => {
    expect(identifyRabin2(banner, ["-uj", path])).toBeUndefined();
  });

  it("leaves arguments that are not the resources request alone", () => {
    const sections = ["-Sj", path];
    expect(identifyRabin2("rabin2 6.1.0 0 @ linux-arm-64", sections)).toEqual({
      identity: { id: "rabin2", name: "Rabin2", version: "6.1.0" },
      limitations: [],
      arguments: sections,
    });
  });

  it("probes the banner before a command whose flag depends on the release", () => {
    expect(RABIN2_VERSION_PROBE.arguments).toEqual(["-v"]);
    expect(RABIN2_VERSION_PROBE.identify).toBe(identifyRabin2);
  });

  it("refuses the resources request, and only it, when the banner identifies nothing", () => {
    const refusal = RABIN2_VERSION_PROBE.requiresIdentification?.([
      "-uj",
      path,
    ]);
    expect(refusal?.reason).toContain("6.2.0");
    expect(refusal?.userMessage).toContain("resources");
    expect(refusal?.remediationAction).toContain("REA_R2_COMMAND");
    expect(
      RABIN2_VERSION_PROBE.requiresIdentification?.(["-Sj", path]),
    ).toBeUndefined();
  });

  it("names the rabin2 provider", () => {
    expect(RABIN2_PROVIDER_IDENTITY).toEqual({
      id: "rabin2",
      name: "Rabin2",
      version: null,
    });
  });

  it("rejects operations outside the read-only metadata set", () => {
    expect([...RABIN2_ARTIFACT_OPERATIONS]).not.toContain("dwarf");
    expect(
      rabin2InputSchema.safeParse({ path, operation: "dwarf" }).success,
    ).toBe(false);
    expect(
      rabin2InputSchema.safeParse({ path, operation: "extract" }).success,
    ).toBe(false);
    expect(
      rabin2InputSchema.safeParse({ path, operation: "sections", extra: true })
        .success,
    ).toBe(false);
  });
});
