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
    const manifest = parseDotnetDepsJson(SAMPLE_DEPS_JSON);
    expect(manifest).toBeDefined();
    expect(manifest?.runtime_target).toBe(".NETCoreApp,Version=v6.0");
    expect(manifest?.targets).toEqual([".NETCoreApp,Version=v6.0"]);

    expect(
      lookupDotnetDepsDll(manifest!, "Microsoft.ApplicationInsights.dll"),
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

  it("matches DLL filenames case-insensitively and returns undefined for non-deps JSON", () => {
    const manifest = parseDotnetDepsJson(SAMPLE_DEPS_JSON);
    expect(
      lookupDotnetDepsDll(manifest!, "microsoft.applicationinsights.dll"),
    ).toHaveLength(1);
    expect(parseDotnetDepsJson("{not valid json")).toBeUndefined();
    expect(parseDotnetDepsJson("{}")).toBeUndefined();
  });
});
