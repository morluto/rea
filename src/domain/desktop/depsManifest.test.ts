import { describe, expect, it } from "vitest";

import { parseDotnetDepsJson } from "./depsManifest.js";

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
  it("retains each runtime DLL with its package and asset path", () => {
    const parsed = parseDotnetDepsJson(SAMPLE_DEPS_JSON);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.diagnostics).toEqual([]);
    expect(parsed.value.manifest.runtime_target).toBe(
      ".NETCoreApp,Version=v6.0",
    );
    expect(parsed.value.manifest.targets).toEqual([".NETCoreApp,Version=v6.0"]);

    expect(parsed.value.manifest.assets).toEqual([
      {
        target: ".NETCoreApp,Version=v6.0",
        library: "MSBuild/17.3.4",
        asset_path: "MSBuild.dll",
        file_name: "MSBuild.dll",
        asset_kind: "runtime",
      },
      {
        target: ".NETCoreApp,Version=v6.0",
        library: "Microsoft.ApplicationInsights/2.20.0",
        asset_path: "lib/netstandard2.0/Microsoft.ApplicationInsights.dll",
        file_name: "Microsoft.ApplicationInsights.dll",
        asset_kind: "runtime",
      },
    ]);
  });

  it("accepts one preamble in decoded manifest text", () => {
    expect(parseDotnetDepsJson("\uFEFF" + SAMPLE_DEPS_JSON)).toEqual(
      parseDotnetDepsJson(SAMPLE_DEPS_JSON),
    );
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
    const library = {
      target: ".NETCoreApp,Version=v8.0",
      library: "SQLitePCLRaw.lib.e_sqlite3/2.1.8",
    };
    expect(parsed.value.manifest.assets).toEqual([
      {
        ...library,
        asset_path: "runtimes/win-x64/native/e_sqlite3.dll",
        file_name: "e_sqlite3.dll",
        asset_kind: "native",
      },
      {
        ...library,
        asset_path: "runtimes/linux-x64/lib/net8.0/Helper.dll",
        file_name: "Helper.dll",
        asset_kind: "runtime",
      },
      {
        ...library,
        asset_path: "runtimes/fr/resources/Strings.resources.dll",
        file_name: "Strings.resources.dll",
        asset_kind: "resource",
      },
    ]);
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

describe("depsManifest empty runtime groups", () => {
  it("omits empty runtime groups without charging their placeholders as files", () => {
    const runtimeTargets = {
      "runtime/unix/lib/_._": { rid: "unix", assetType: "runtime" },
      "runtime/win/native/_._": { rid: "win", assetType: "native" },
      "runtimes/osx/lib/net8.0/Core.dll": { rid: "osx", assetType: "runtime" },
    };
    const text = JSON.stringify({
      targets: { "net8.0": { "Demo/1.0": { runtimeTargets } } },
    });
    for (const budget of [undefined, 768]) {
      expect(parseDotnetDepsJson(text, budget)).toMatchObject({
        ok: true,
        value: {
          manifest: {
            targets: ["net8.0"],
            assets: [{ file_name: "Core.dll", asset_kind: "runtime" }],
          },
          diagnostics: [],
        },
      });
    }
  });

  it("limits the empty group convention to runtime and native runtimeTargets", () => {
    const library = {
      runtime: { "lib/_._": {} },
      native: { "native/_._": {} },
      runtimeTargets: {
        "custom\\win\\_._": { assetType: "native" },
        "fr/_._": { assetType: "resources" },
        "lib/_._.dll": { assetType: "runtime" },
        "other/_._": {},
      },
    };
    const parsed = parseDotnetDepsJson(
      JSON.stringify({ targets: { T: { lib: library } } }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(
      parsed.value.manifest.assets.map(({ asset_path }) => asset_path),
    ).toEqual(["lib/_._", "native/_._", "fr/_._", "lib/_._.dll"]);
    expect(parsed.value.diagnostics).toEqual([
      expect.stringContaining("other/_._"),
    ]);
  });

  it("refunds a superseded diagnostic when the last entry marks an empty runtime group", () => {
    const text =
      '{"targets":{"T":{"lib":{"runtimeTargets":{"_._":{},"_._":{"assetType":"runtime"}}}}}}';
    expect(parseDotnetDepsJson(text)).toMatchObject({
      ok: true,
      value: { manifest: { assets: [] }, diagnostics: [], diagnosticsBytes: 0 },
    });
  });
});

describe("depsManifest streaming bounds and syntax", () => {
  it("bounds allocation while streaming unused JSON subtrees and deep nesting", () => {
    // 100k flat empty arrays in an unused property never build JS arrays in heap.
    const wideUnused = `{"libraries":[${"[],".repeat(100_000)}[]],"targets":{".NETCoreApp,Version=v8.0":{"Pkg/1.0.0":{"runtime":{"lib/Foo.dll":{}}}}}}`;
    const parsedWide = parseDotnetDepsJson(wideUnused, 1024);
    expect(parsedWide.ok).toBe(true);
    if (!parsedWide.ok) return;
    expect(parsedWide.value.manifest.assets).toHaveLength(1);
    expect(parsedWide.value.manifest.assets[0]?.file_name).toBe("Foo.dll");

    // Deeply nested unused arrays trip maxRetainedBytes cleanly without parsing a tree.
    const deepUnused = `{"libraries":${"[".repeat(500)}0${"]".repeat(500)},"targets":{}}`;
    const deepLimited = parseDotnetDepsJson(deepUnused, 256);
    expect(deepLimited).toEqual({
      ok: false,
      error: expect.objectContaining({ kind: "limit" }),
    });

    // Oversized retained target key is refused before string materialization.
    const hugeTarget = `{"targets":{"${"T".repeat(10_000)}":{}}}`;
    const hugeLimited = parseDotnetDepsJson(hugeTarget, 512);
    expect(hugeLimited).toEqual({
      ok: false,
      error: expect.objectContaining({ kind: "limit" }),
    });
  });

  it("validates RFC 8259 syntax, UTF-8 byte inputs, escapes, and property ordering", () => {
    const escapedJson = Buffer.from(
      '{"targets":{".NETCoreApp,Version=v8.0":{"Pkg\\u0041/1.0.0":{"runtime":{"lib\\\\Foo.dll":{}},"extra":[-0,1.5e-3,true,false,null]}}},"runtimeTarget":{"name":".NETCoreApp,Version=v8.0"}}',
      "utf8",
    );
    const parsedEscaped = parseDotnetDepsJson(escapedJson);
    expect(parsedEscaped.ok).toBe(true);
    if (!parsedEscaped.ok) return;
    expect(parsedEscaped.value.manifest.runtime_target).toBe(
      ".NETCoreApp,Version=v8.0",
    );
    expect(parsedEscaped.value.manifest.assets[0]).toMatchObject({
      library: "PkgA/1.0.0",
      asset_path: "lib\\Foo.dll",
      file_name: "Foo.dll",
    });

    expect(parseDotnetDepsJson('{"targets":{},}')).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
    expect(parseDotnetDepsJson('{"targets":{}} trailing')).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
    expect(parseDotnetDepsJson('{"targets":[]}')).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
    expect(parseDotnetDepsJson(Uint8Array.of(0x7b, 0xff, 0x7d))).toMatchObject({
      ok: false,
      error: { kind: "malformed" },
    });
  });

  it.each(['{"name":"\\uD83D\\uDE00x"}', '"\\uD83D\\uDE00x"'])(
    "credits the previous runtime target when replacing it with %s",
    (replacement) => {
      const json = `{"runtimeTarget":{"name":"v1"},"runtimeTarget":${replacement},"targets":{}}`;
      expect(parseDotnetDepsJson(json, 6)).toMatchObject({
        ok: true,
        value: { manifest: { runtime_target: "😀x" } },
      });
      expect(parseDotnetDepsJson(json, 5)).toMatchObject({
        ok: false,
        error: { kind: "limit" },
      });
    },
  );

  it("replaces duplicate target, library, section, and asset keys with final values", () => {
    const duplicateJson =
      '{"targets":{".NETCoreApp,Version=v8.0":{"SecPkg/1.0":{"runtime":{"Old.dll":{}},"runtime":{"Same.dll":{},"Same.dll":{},"New.dll":{}}},"DupPkg/1.0":{"runtime":{"FirstPkg.dll":{}}},"DupPkg/1.0":{"runtime":{"UpdatedPkg.dll":{}}}},"OtherTarget":{"A/1":{"runtime":{"Stale.dll":{}}}},"OtherTarget":{"B/1":{"runtime":{"Kept.dll":{}}}}}}';
    const parsed = parseDotnetDepsJson(duplicateJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.manifest.targets).toEqual([
      ".NETCoreApp,Version=v8.0",
      "OtherTarget",
    ]);
    expect(
      parsed.value.manifest.assets.map((asset) => asset.file_name),
    ).toEqual(["Same.dll", "New.dll", "UpdatedPkg.dll", "Kept.dll"]);
  });

  it("derives parser depth limits strictly from maxRetainedBytes rather than a fixed ceiling", () => {
    const deepValid = `{"libraries":${"[".repeat(5_000)}0${"]".repeat(5_000)},"targets":{".NETCoreApp,Version=v8.0":{"Pkg/1.0":{"runtime":{"Ok.dll":{}}}}}}`;
    const withinBudget = parseDotnetDepsJson(deepValid, 2 * 1024 * 1024);
    expect(withinBudget.ok).toBe(true);
    if (!withinBudget.ok) return;
    expect(withinBudget.value.manifest.assets[0]?.file_name).toBe("Ok.dll");

    const tightBudget = parseDotnetDepsJson(deepValid, 1024);
    expect(tightBudget.ok).toBe(false);
    if (tightBudget.ok) return;
    expect(tightBudget.error.kind).toBe("limit");
    expect(tightBudget.error.message).toContain("1024");
  });

  it("ignores inherited Object.prototype library field names and bounds empty libraries against maxRetainedBytes", () => {
    const protoJson =
      '{"targets":{".NETCoreApp,Version=v8.0":{"Pkg/1.0":{"toString":{"Poison.dll":{}},"__proto__":{"Poison2.dll":{}},"constructor":{"Poison3.dll":{}},"valueOf":{"Poison4.dll":{}},"runtime":{"lib/Safe.dll":{}}}}}}';
    const protoParsed = parseDotnetDepsJson(protoJson);
    expect(protoParsed.ok).toBe(true);
    if (!protoParsed.ok) return;
    expect(protoParsed.value.manifest.assets).toEqual([
      {
        target: ".NETCoreApp,Version=v8.0",
        library: "Pkg/1.0",
        asset_path: "lib/Safe.dll",
        file_name: "Safe.dll",
        asset_kind: "runtime",
      },
    ]);

    const distinctEmptyLibs = Array.from(
      { length: 200 },
      (_, index) => `"EmptyPkg-${index}/1.0.0":{}`,
    ).join(",");
    const emptyOverBudget = parseDotnetDepsJson(
      `{"targets":{".NETCoreApp,Version=v8.0":{${distinctEmptyLibs}}}}`,
      1024,
    );
    expect(emptyOverBudget.ok).toBe(false);
    if (emptyOverBudget.ok) return;
    expect(emptyOverBudget.error.kind).toBe("limit");
    expect(emptyOverBudget.error.message).toContain("1024");

    const repeatedEmptyLib = Array.from(
      { length: 200 },
      () => '"RepeatedEmpty/1.0.0":{}',
    ).join(",");
    const repeatedWithinBudget = parseDotnetDepsJson(
      `{"targets":{".NETCoreApp,Version=v8.0":{${repeatedEmptyLib},"Keep/1.0.0":{"runtime":{"Kept.dll":{}}}}}}`,
      1024,
    );
    expect(repeatedWithinBudget.ok).toBe(true);
    if (!repeatedWithinBudget.ok) return;
    expect(repeatedWithinBudget.value.manifest.assets[0]?.file_name).toBe(
      "Kept.dll",
    );
  });
});
