import { describe, expect, it } from "vitest";

import { lookupDotnetDepsDll, parseDotnetDepsJson } from "./depsManifest.js";

const SAMPLE_DEPS_JSON = JSON.stringify({
  runtimeTarget: {
    name: ".NETCoreApp,Version=v6.0",
    signature: "",
  },
  targets: {
    ".NETCoreApp,Version=v6.0": {
      "MSBuild/17.3.4": {
        runtime: {
          "MSBuild.dll": {},
        },
      },
      "Microsoft.ApplicationInsights/2.20.0": {
        runtime: {
          "lib/netstandard2.0/Microsoft.ApplicationInsights.dll": {
            assemblyVersion: "2.20.0.103",
            fileVersion: "2.20.0.103",
          },
        },
      },
    },
  },
  libraries: {
    "Microsoft.ApplicationInsights/2.20.0": {
      type: "package",
      serviceable: true,
    },
  },
});

describe("depsManifest", () => {
  it("parses .deps.json targets and looks up a deployed DLL's NuGet package and asset path", () => {
    const parsed = parseDotnetDepsJson(SAMPLE_DEPS_JSON);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.diagnostics).toEqual([]);
    expect(parsed.value.manifest.runtime_target).toBe(
      ".NETCoreApp,Version=v6.0",
    );
    expect(parsed.value.manifest.targets).toEqual([".NETCoreApp,Version=v6.0"]);

    expect(
      lookupDotnetDepsDll(
        parsed.value.manifest,
        "Microsoft.ApplicationInsights.dll",
      ),
    ).toEqual([
      {
        target: ".NETCoreApp,Version=v6.0",
        library: "Microsoft.ApplicationInsights/2.20.0",
        asset_path: "lib/netstandard2.0/Microsoft.ApplicationInsights.dll",
        file_name: "Microsoft.ApplicationInsights.dll",
        asset_kind: "runtime",
      },
    ]);
  });

  it("returns Result errors on damaged JSON/targets and enforces retained byte budget before allocating", () => {
    const invalidJson = parseDotnetDepsJson("{not valid json");
    expect(invalidJson.ok).toBe(false);
    const missingTargets = parseDotnetDepsJson("{}");
    expect(missingTargets.ok).toBe(false);

    const overBudget = parseDotnetDepsJson(SAMPLE_DEPS_JSON, 100);
    expect(overBudget).toEqual({
      ok: false,
      error: expect.objectContaining({ kind: "limit" }),
    });
  });
});
