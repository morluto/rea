import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { DesktopApplicationReader } from "./DesktopApplicationReader.js";

const target = ".NETCoreApp,Version=v6.0";
const sampleDeps = {
  runtimeTarget: { name: target },
  targets: {
    [target]: {
      "Microsoft.ApplicationInsights/2.20.0": {
        runtime: {
          "lib/netstandard2.0/Microsoft.ApplicationInsights.dll": {},
        },
      },
    },
  },
};

describe("DesktopApplicationReader .deps.json probing", () => {
  it.each([
    { form: "object", preamble: "", runtimeTarget: sampleDeps.runtimeTarget },
    {
      form: "object with a BOM",
      preamble: "\uFEFF",
      runtimeTarget: sampleDeps.runtimeTarget,
    },
    { form: "string", preamble: "", runtimeTarget: target },
  ])(
    "emits dotnet-deps-manifest with runtimeTarget as $form",
    async ({ preamble, runtimeTarget }) => {
      const dir = await createTestTempDirectory("rea-deps-");
      await writeFile(
        join(dir, "MSBuild.deps.json"),
        preamble + JSON.stringify({ ...sampleDeps, runtimeTarget }),
        "utf8",
      );

      const reader = new DesktopApplicationReader();
      const result = await reader.inspect({
        path: dir,
        max_entries: 100,
        max_probe_bytes: 65536,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const depsFile = result.value.files.find((f) =>
        f.path.endsWith("MSBuild.deps.json"),
      );
      expect(depsFile?.read_status).toBe("examined");
      const fact = depsFile?.facts.find(
        (f) => f.kind === "dotnet-deps-manifest",
      );
      expect(fact?.value).toMatchObject({
        runtime_target: ".NETCoreApp,Version=v6.0",
        assets: [
          {
            target: ".NETCoreApp,Version=v6.0",
            library: "Microsoft.ApplicationInsights/2.20.0",
            asset_path: "lib/netstandard2.0/Microsoft.ApplicationInsights.dll",
            file_name: "Microsoft.ApplicationInsights.dll",
            asset_kind: "runtime",
          },
        ],
      });
    },
  );

  it("marks .deps.json partial when max_probe_bytes is too small to read it", async () => {
    const dir = await createTestTempDirectory("rea-deps-limit-");
    await writeFile(
      join(dir, "App.deps.json"),
      JSON.stringify(sampleDeps),
      "utf8",
    );

    const reader = new DesktopApplicationReader();
    const result = await reader.inspect({
      path: dir,
      max_entries: 100,
      max_probe_bytes: 100,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.coverage.status).toBe("partial");
    const depsFile = result.value.files.find((f) =>
      f.path.endsWith("App.deps.json"),
    );
    expect(depsFile?.read_status).toBe("partial");
    expect(depsFile?.issues.length).toBeGreaterThan(0);
  });

  it("reports malformed UTF-8 in row.issues without replacing invalid bytes with U+FFFD", async () => {
    const dir = await createTestTempDirectory("rea-deps-utf8-");
    const prefix = Buffer.from(
      '{"targets":{".NETCoreApp,Version=v8.0":{"Pkg',
      "utf8",
    );
    const suffix = Buffer.from(
      '/1.0.0":{"runtime":{"lib/Bad.dll":{}}}}}}',
      "utf8",
    );
    await writeFile(
      join(dir, "Broken.deps.json"),
      Buffer.concat([prefix, Uint8Array.of(0xc3, 0x28), suffix]),
    );

    const reader = new DesktopApplicationReader();
    const result = await reader.inspect({
      path: dir,
      max_entries: 100,
      max_probe_bytes: 65536,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const depsFile = result.value.files.find((f) =>
      f.path.endsWith("Broken.deps.json"),
    );
    expect(depsFile?.read_status).toBe("partial");
    expect(depsFile?.issues.some((issue) => /UTF-8/i.test(issue))).toBe(true);
    expect(
      depsFile?.facts.find((f) => f.kind === "dotnet-deps-manifest"),
    ).toBeUndefined();
  });

  it("ignores prototype-named library fields and preserves limit details when .deps.json exceeds retained stack budget", async () => {
    const dir = await createTestTempDirectory("rea-deps-bounds-");
    await writeFile(
      join(dir, "ProtoSafe.deps.json"),
      '{"targets":{".NETCoreApp,Version=v8.0":{"Pkg/1.0":{"toString":{"Ghost.dll":{}},"__proto__":{"Ghost2.dll":{}},"runtime":{"lib/Real.dll":{}}}}}}',
      "utf8",
    );
    const deepOverflow = `{"libraries":${"[".repeat(550_000)}0${"]".repeat(550_000)},"targets":{}}`;
    await writeFile(join(dir, "DeepStack.deps.json"), deepOverflow, "utf8");

    const reader = new DesktopApplicationReader();
    const result = await reader.inspect({
      path: dir,
      max_entries: 100,
      max_probe_bytes: 8_388_608,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const protoFile = result.value.files.find((f) =>
      f.path.endsWith("ProtoSafe.deps.json"),
    );
    expect(protoFile?.read_status).toBe("examined");
    const protoFact = protoFile?.facts.find(
      (f) => f.kind === "dotnet-deps-manifest",
    );
    expect(protoFact?.value).toMatchObject({
      assets: [
        {
          file_name: "Real.dll",
          asset_kind: "runtime",
        },
      ],
    });

    const deepFile = result.value.files.find((f) =>
      f.path.endsWith("DeepStack.deps.json"),
    );
    expect(deepFile?.read_status).toBe("partial");
    expect(
      deepFile?.issues.some(
        (issue) =>
          /nesting depth/i.test(issue) &&
          /\d+\s+bytes\s+retained allowance/i.test(issue),
      ),
    ).toBe(true);
  });
});
