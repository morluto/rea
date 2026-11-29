import { afterEach, describe, expect, it } from "vitest";
import { createInspectionResources } from "../../tests/fixtures/inspectionResources.js";
import { AnalysisCancelledError } from "../domain/analysisErrorBase.js";
import { err, ok } from "../domain/result.js";
import type { GhidraJavaRequirement } from "./GhidraInstallationPolicy.js";
import {
  discoverCompatibleGhidraJavaCandidates,
  MAX_JDK_CANDIDATE_DIRECTORY_ENTRIES,
  MAX_JDK_CANDIDATE_PROBES,
  parseMacOsJavaHomeList,
  type GhidraJavaCandidateHost,
} from "./GhidraJavaCandidates.js";
import type { GhidraJavaObservation } from "./GhidraJavaProbe.js";

let inspectionResources = createInspectionResources();
afterEach(async () => {
  await inspectionResources.close();
  inspectionResources = createInspectionResources();
});

const min25: GhidraJavaRequirement = {
  minimumMajor: 25,
  maximumMajor: null,
  unresolved: null,
};

const jdkObservation = (
  home: string,
  major: number,
  overrides: Partial<GhidraJavaObservation> = {},
): GhidraJavaObservation => ({
  version: `${String(major)}.0.1`,
  major,
  home,
  bits: 64,
  runtime: "jdk",
  ...overrides,
});

describe("parseMacOsJavaHomeList", () => {
  it("extracts unique home paths including spaces from java_home -V output", () => {
    const sample = [
      "Matching Java Virtual Machines (3):",
      '    27.0.1 (arm64) "Homebrew" - "OpenJDK 27.0.1" /opt/homebrew/Cellar/openjdk/27.0.1/libexec/openjdk.jdk/Contents/Home',
      '    21.0.5 (arm64) "Eclipse Adoptium" - "Temurin-21.0.5+11" /Library/Java/JavaVirtualMachines/My Temurin 21.jdk/Contents/Home',
      '    27.0.1 (arm64) "Duplicate" - "OpenJDK 27.0.1" /opt/homebrew/Cellar/openjdk/27.0.1/libexec/openjdk.jdk/Contents/Home',
      "",
    ].join("\n");

    expect(parseMacOsJavaHomeList(sample)).toEqual([
      "/opt/homebrew/Cellar/openjdk/27.0.1/libexec/openjdk.jdk/Contents/Home",
      "/Library/Java/JavaVirtualMachines/My Temurin 21.jdk/Contents/Home",
    ]);
  });
});

describe("discoverCompatibleGhidraJavaCandidates", () => {
  it("discovers compatible macOS JDKs from java_home and Homebrew kegs without probing excluded or out-of-range runtimes", async () => {
    const probed: string[] = [];
    const jdk21 = "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home";
    const jdk27 = "/opt/homebrew/Cellar/openjdk/27.0.1/libexec/openjdk.jdk/Contents/Home";
    const jdk25 = "/opt/homebrew/opt/openjdk@25/libexec/openjdk.jdk/Contents/Home";
    const host: GhidraJavaCandidateHost = {
      directoryEntries: (dir) =>
        dir === "/opt/homebrew/opt" ? ["openjdk@21", "openjdk@25"] : [],
      executable: (cmd) =>
        cmd === `${jdk21}/bin/java` ||
        cmd === `${jdk27}/bin/java` ||
        cmd === `${jdk25}/bin/java` ||
        cmd === "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin/java",
      realpath: (cmd) =>
        cmd === "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin/java"
          ? `${jdk27}/bin/java`
          : cmd,
      listMacOsJavaHomes: async () => [jdk21, jdk27],
      probeJava: async (cmd) => {
        probed.push(cmd);
        if (cmd === `${jdk21}/bin/java`) return ok(jdkObservation(jdk21, 21));
        if (cmd === `${jdk27}/bin/java`) return ok(jdkObservation(jdk27, 27));
        if (cmd === `${jdk25}/bin/java`) return ok(jdkObservation(jdk25, 25));
        return err({
          _tag: "GhidraJavaProbeFailure",
          code: "runtime_missing",
          detail: "missing",
        });
      },
    };

    const result = await discoverCompatibleGhidraJavaCandidates(
      min25,
      {
        environment: { JAVA_HOME: jdk21 },
        platform: "darwin",
        architecture: "arm64",
        excludeCommand: `${jdk21}/bin/java`,
        resourceOwner: inspectionResources.owner,
      },
      host,
    );

    expect(result).toEqual([
      { home: jdk27, version: "27.0.1", major: 27 },
      { home: jdk25, version: "25.0.1", major: 25 },
    ]);
    expect(probed).not.toContain(`${jdk21}/bin/java`);
    expect(probed).toHaveLength(2);
  });

  it("discovers compatible Linux JDKs under /usr/lib/jvm and filters non-JDK or 32-bit runtimes", async () => {
    const probed: string[] = [];
    const host: GhidraJavaCandidateHost = {
      directoryEntries: (dir) =>
        dir === "/usr/lib/jvm"
          ? ["default-java", "jdk-25", "jre-25", "jdk-21", "jdk-26-32bit"]
          : [],
      executable: () => true,
      realpath: (cmd) =>
        cmd === "/usr/lib/jvm/default-java/bin/java"
          ? "/usr/lib/jvm/jdk-25/bin/java"
          : cmd,
      listMacOsJavaHomes: async () => [],
      probeJava: async (cmd) => {
        probed.push(cmd);
        if (cmd === "/usr/lib/jvm/jdk-25/bin/java")
          return ok(jdkObservation("/usr/lib/jvm/jdk-25", 25));
        if (cmd === "/usr/lib/jvm/jre-25/bin/java")
          return ok(jdkObservation("/usr/lib/jvm/jre-25", 25, { runtime: "jre" }));
        if (cmd === "/usr/lib/jvm/jdk-21/bin/java")
          return ok(jdkObservation("/usr/lib/jvm/jdk-21", 21));
        if (cmd === "/usr/lib/jvm/jdk-26-32bit/bin/java")
          return ok(jdkObservation("/usr/lib/jvm/jdk-26-32bit", 26, { bits: 32 }));
        return err({
          _tag: "GhidraJavaProbeFailure",
          code: "runtime_unavailable",
          detail: "failed",
        });
      },
    };

    const result = await discoverCompatibleGhidraJavaCandidates(
      min25,
      {
        environment: {},
        platform: "linux",
        architecture: "x64",
        resourceOwner: inspectionResources.owner,
      },
      host,
    );

    expect(result).toEqual([{ home: "/usr/lib/jvm/jdk-25", version: "25.0.1", major: 25 }]);
    expect(probed).toHaveLength(4);
  });

  it("caps directory entries and probes at the configured bounds", async () => {
    const entries = Array.from(
      { length: MAX_JDK_CANDIDATE_DIRECTORY_ENTRIES + 10 },
      (_, i) => `jdk-${String(i).padStart(3, "0")}`,
    );
    const probed: string[] = [];
    const host: GhidraJavaCandidateHost = {
      directoryEntries: () => entries,
      executable: () => true,
      realpath: (cmd) => cmd,
      listMacOsJavaHomes: async () => [],
      probeJava: async (cmd) => {
        probed.push(cmd);
        return err({
          _tag: "GhidraJavaProbeFailure",
          code: "runtime_unavailable",
          detail: "skip",
        });
      },
    };

    const result = await discoverCompatibleGhidraJavaCandidates(
      min25,
      {
        environment: {},
        platform: "linux",
        architecture: "x64",
        resourceOwner: inspectionResources.owner,
      },
      host,
    );

    expect(result).toEqual([]);
    expect(probed).toHaveLength(MAX_JDK_CANDIDATE_PROBES);
  });

  it("rethrows AnalysisError cancellations and skips unresolved requirements", async () => {
    const unresolved: GhidraJavaRequirement = {
      minimumMajor: null,
      maximumMajor: null,
      unresolved: "missing",
    };
    const host: GhidraJavaCandidateHost = {
      directoryEntries: () => ["jdk-25"],
      executable: () => true,
      realpath: (cmd) => cmd,
      listMacOsJavaHomes: async () => [],
      probeJava: async () => err(new AnalysisCancelledError()),
    };

    expect(
      await discoverCompatibleGhidraJavaCandidates(
        unresolved,
        {
          environment: {},
          platform: "linux",
          architecture: "x64",
          resourceOwner: inspectionResources.owner,
        },
        host,
      ),
    ).toEqual([]);

    await expect(
      discoverCompatibleGhidraJavaCandidates(
        min25,
        {
          environment: {},
          platform: "linux",
          architecture: "x64",
          resourceOwner: inspectionResources.owner,
        },
        host,
      ),
    ).rejects.toBeInstanceOf(AnalysisCancelledError);
  });
});
