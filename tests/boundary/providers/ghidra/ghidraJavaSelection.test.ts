import { afterEach, describe, expect, it } from "vitest";

import { err, ok } from "../../../../src/domain/result.js";
import { selectGhidraJava } from "../../../../src/ghidra/GhidraJavaSelection.js";
import type {
  GhidraJavaObservation,
  GhidraJavaProbeFailure,
} from "../../../../src/ghidra/GhidraJavaProbe.js";
import { createInspectionResources } from "../../../fixtures/inspectionResources.js";

let resources = createInspectionResources();
afterEach(async () => {
  await resources.close();
  resources = createInspectionResources();
});

const HOMEBREW_JAVA =
  "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin/java";

const timeout: GhidraJavaProbeFailure = {
  _tag: "GhidraJavaProbeFailure",
  code: "runtime_unavailable",
  detail: "/usr/bin/java: Java command timed out",
  processErrorCode: "ETIMEDOUT",
  timeoutMs: 15_000,
};

const observation: GhidraJavaObservation = {
  version: "25.0.1",
  major: 25,
  home: "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home",
  bits: 64,
  runtime: "jdk",
  osName: "Mac OS X",
  osArch: "aarch64",
};

describe("Ghidra macOS Java selection", () => {
  it("does not replace a Java launcher whose probe timed out", async () => {
    const probed: string[] = [];
    const selection = await selectGhidraJava(
      {
        javaHome: undefined,
        environment: { PATH: "/usr/bin" },
        resourceOwner: resources.owner,
        probe: true,
        platform: "darwin",
        architecture: "arm64",
        javaRequirement: {
          minimumMajor: 25,
          maximumMajor: null,
          unresolved: null,
        },
      },
      {
        executable: (path) =>
          path === "/usr/bin/java" || path === HOMEBREW_JAVA,
        directoryEntries: (directory) =>
          directory === "/opt/homebrew/opt" ? ["openjdk"] : [],
        probeJava: (command) => {
          probed.push(command);
          return command === "/usr/bin/java" ? err(timeout) : ok(observation);
        },
      },
    );

    expect(probed).toEqual(["/usr/bin/java"]);
    expect(selection.javaCommand).toBe("/usr/bin/java");
    expect(selection.java).toBeUndefined();
    expect(selection.javaProbeFailure).toMatchObject({ timeoutMs: 15_000 });
    expect(selection.javaDiscoveryFailures).toEqual([]);
  });
});
