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

  it("extracts platform-specific runtimeTargets assets using assetType", () => {
    const portable = JSON.stringify({
      runtimeTarget: { name: ".NETCoreApp,Version=v8.0" },
      targets: {
        ".NETCoreApp,Version=v8.0": {
          "SQLitePCLRaw.lib.e_sqlite3/2.1.8": {
            runtimeTargets: {
              "runtimes/win-x64/native/e_sqlite3.dll": {
                assetType: "native",
                rid: "win-x64",
              },
              "runtimes/linux-x64/lib/net8.0/Helper.dll": {
                assetType: "runtime",
                rid: "linux-x64",
              },
              "runtimes/fr/resources/Strings.resources.dll": {
                assetType: "resources",
              },
            },
          },
        },
      },
    });
    const parsed = parseDotnetDepsJson(portable);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(lookupDotnetDepsDll(parsed.value.manifest, "e_sqlite3.dll")).toEqual(
      [
        {
          target: ".NETCoreApp,Version=v8.0",
          library: "SQLitePCLRaw.lib.e_sqlite3/2.1.8",
          asset_path: "runtimes/win-x64/native/e_sqlite3.dll",
          file_name: "e_sqlite3.dll",
          asset_kind: "native",
        },
      ],
    );
    expect(
      lookupDotnetDepsDll(parsed.value.manifest, "Strings.resources.dll")[0]
        ?.asset_kind,
    ).toBe("resource");
  });

  it("charges malformed entry diagnostics against maxRetainedBytes", () => {
    const malformed = JSON.stringify({
      targets: {
        ["T".repeat(256)]: {
          libA: "not-an-object",
          libB: "not-an-object",
        },
      },
    });
    const capped = parseDotnetDepsJson(malformed, 800);
    expect(capped).toEqual({
      ok: false,
      error: expect.objectContaining({ kind: "limit" }),
    });
  });

  it("diagnoses missing or unknown runtimeTargets assetType instead of inventing runtime", () => {
    const unknown = JSON.stringify({
      targets: {
        ".NETCoreApp,Version=v8.0": {
          "Pkg/1.0.0": {
            runtimeTargets: {
              "runtimes/linux-x64/native/missing.so": {},
              "runtimes/linux-x64/other/weird.bin": { assetType: "unknown" },
            },
          },
        },
      },
    });
    const parsed = parseDotnetDepsJson(unknown);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.manifest.assets).toEqual([]);
    expect(parsed.value.diagnostics.length).toBe(2);
  });
});
