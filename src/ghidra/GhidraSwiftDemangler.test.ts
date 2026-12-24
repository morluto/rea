import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createTestArtifactResourceScope } from "../../tests/fixtures/artifactResourceScope.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import {
  GhidraHeadlessLauncher,
  type GhidraHeadlessLauncherOptions,
} from "./GhidraLauncher.js";
import { xcodeSwiftDemangler } from "./GhidraSwiftDemangler.js";

const it = test.skipIf(process.platform === "win32");

const STANDALONE = "/toolchain/usr/bin/swift-demangle";

const launchedDemangler = async (
  options: Partial<GhidraHeadlessLauncherOptions>,
  session: {
    readonly packedProgram?: true;
    readonly signal?: AbortSignal;
  } = {},
) => {
  const runtimeRoot = await createTestTempDirectory("rea-ghidra-swift-");
  const packedPath = join(runtimeRoot, "program.gzf");
  if (session.packedProgram) await writeFile(packedPath, "");
  let launched: NodeJS.ProcessEnv | undefined;
  let lookups = 0;
  const result = await new GhidraHeadlessLauncher({
    environment: {},
    platform: "darwin",
    analyzeHeadlessPath: join(runtimeRoot, "support", "analyzeHeadless"),
    configurationDirectoryName: "ghidra_test_PUBLIC",
    javaHome: "/jdk",
    bridgeScriptPath: join(runtimeRoot, "ReaGhidraBridge.java"),
    swiftDemangler: async () => {
      lookups++;
      return STANDALONE;
    },
    javaLaunch: async ({ environment }) => {
      launched = environment;
      throw new Error("stop before spawning Ghidra");
    },
    ...options,
  }).launch(
    {
      runtimeRoot,
      transport: "unix-socket",
      endpointPath: join(runtimeRoot, "endpoint.sock"),
      token: "test-token",
      runId: "test-run",
      targetPath: join(runtimeRoot, "target.bin"),
      targetSha256: "0".repeat(64),
      providerVersion: "test",
      profileDigest: "test",
      ...(session.packedProgram
        ? {
            packedProgram: {
              path: packedPath,
              sha256:
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            },
          }
        : {}),
    },
    {
      resourceScope: createTestArtifactResourceScope(),
      ...(session.signal === undefined ? {} : { signal: session.signal }),
    },
  );
  if (result.ok) throw new Error("Expected the launch to stop");
  if (launched === undefined) throw result.error;
  return { selected: launched["GHIDRA_SWIFT_DEMANGLER"], lookups };
};

describe("Ghidra Swift demangler selection", () => {
  it("gives a macOS import the standalone Xcode demangler", async () => {
    expect(await launchedDemangler({})).toEqual({
      selected: STANDALONE,
      lookups: 1,
    });
  });

  it("keeps the demangler the caller selected", async () => {
    expect(
      await launchedDemangler({
        environment: { GHIDRA_SWIFT_DEMANGLER: "/custom/swift" },
      }),
    ).toEqual({ selected: "/custom/swift", lookups: 0 });
  });

  it("leaves Ghidra's own lookup in place when Xcode has no demangler", async () => {
    expect(
      await launchedDemangler({ swiftDemangler: async () => undefined }),
    ).toMatchObject({ selected: undefined });
  });

  it("does not look up a demangler on Linux", async () => {
    expect(await launchedDemangler({ platform: "linux" })).toEqual({
      selected: undefined,
      lookups: 0,
    });
  });

  it("does not look up a demangler for a restored checkpoint", async () => {
    expect(await launchedDemangler({}, { packedProgram: true })).toEqual({
      selected: undefined,
      lookups: 0,
    });
  });
});

it("stops the launch when the caller cancels during the lookup", async () => {
  const controller = new AbortController();
  await expect(
    launchedDemangler(
      {
        swiftDemangler: async () => {
          controller.abort();
          return undefined;
        },
      },
      { signal: controller.signal },
    ),
  ).rejects.toBeInstanceOf(AnalysisCancelledError);
});

describe("Xcode Swift demangler lookup", () => {
  const xcrun = async (script: string): Promise<string> => {
    const path = join(await createTestTempDirectory("rea-xcrun-"), "xcrun");
    await writeFile(path, `#!/bin/sh\n${script}\n`);
    await chmod(path, 0o755);
    return path;
  };

  it("asks xcrun for swift-demangle in the caller's environment", async () => {
    expect(
      await xcodeSwiftDemangler({
        xcrun: await xcrun('echo "$DEVELOPER_DIR/$1/$2"'),
        environment: { DEVELOPER_DIR: "/Selected" },
      }),
    ).toBe("/Selected/--find/swift-demangle");
  });

  it.each([
    ["a missing tool", "echo 'unable to find utility' >&2; exit 72"],
    ["no path", "exit 0"],
    ["a relative path", "echo swift-demangle"],
    ["another tool", "echo /usr/bin/swift"],
  ])("selects nothing when xcrun reports %s", async (_case, script) => {
    expect(
      await xcodeSwiftDemangler({
        xcrun: await xcrun(script),
        environment: {},
      }),
    ).toBeUndefined();
  });

  it("selects nothing when xcrun is absent", async () => {
    expect(
      await xcodeSwiftDemangler({ xcrun: "/missing/xcrun", environment: {} }),
    ).toBeUndefined();
  });
});
