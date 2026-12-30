import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInspectionResources } from "../../tests/fixtures/inspectionResources.js";
import {
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { err, ok } from "../domain/result.js";
import { inspectSystemGhidraProvider } from "./GhidraDoctor.js";
import {
  inspectGhidraInstallation,
  type GhidraInstallationInspection,
} from "./GhidraInstallation.js";
import {
  missingJavaProbe,
  simulatedInstallDirectory,
  verifiedGhidraApplicationProperties,
} from "./GhidraInstallation.fixture.js";
import * as candidates from "./GhidraJavaCandidates.js";
import {
  discoverCompatibleGhidraJavaCandidates,
  type GhidraJavaCandidateHost,
} from "./GhidraJavaCandidates.js";
import type {
  GhidraJavaObservation,
  GhidraJavaProbeFailure,
} from "./GhidraJavaProbe.js";

let inspectionResources = createInspectionResources();
afterEach(async () => {
  vi.restoreAllMocks();
  await inspectionResources.close();
  inspectionResources = createInspectionResources();
});

const INSTALL = "/opt/ghidra";

const failedJavaInstallation = async (
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  javaCommand: string,
  properties = "application.version=12.2\napplication.java.min=25\n",
): Promise<GhidraInstallationInspection> =>
  await inspectGhidraInstallation(
    {
      resourceOwner: inspectionResources.owner,
      environment: {},
      platform,
      architecture,
      installDir: platform === "win32" ? "C:\\ghidra" : INSTALL,
      javaHome:
        platform === "win32"
          ? javaCommand.replace(/\\bin\\java\.exe$/u, "")
          : javaCommand.replace(/\/bin\/java$/u, ""),
    },
    {
      readText: () => properties,
      executable: () => true,
      probeJava: () => missingJavaProbe,
    },
  );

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
  osArch: "aarch64",
  osName: "Mac OS X",
  ...overrides,
});

const candidateHost = (
  observations: Readonly<Record<string, GhidraJavaObservation>>,
  entries: Readonly<Record<string, readonly string[]>>,
  probed: string[],
  realpaths: Readonly<Record<string, string>> = {},
): GhidraJavaCandidateHost => ({
  directoryEntries: (path) => entries[path] ?? [],
  executable: (path) => path in observations || path in realpaths,
  realpath: (path) => realpaths[path] ?? path,
  probeJava: (command) => {
    probed.push(command);
    const observed = observations[realpaths[command] ?? command];
    return observed === undefined ? missingJavaProbe : ok(observed);
  },
});

describe("discoverCompatibleGhidraJavaCandidates", () => {
  it("does not look for another JDK when the selected Java timed out", async () => {
    const installation = await failedJavaInstallation(
      "linux",
      "arm64",
      "/opt/jdk/bin/java",
    );
    const home = "/usr/lib/jvm/jdk-25";
    const probed: string[] = [];
    const discover = (inspected: GhidraInstallationInspection) =>
      discoverCompatibleGhidraJavaCandidates(
        inspected,
        { environment: {}, resourceOwner: inspectionResources.owner },
        candidateHost(
          {
            [`${home}/bin/java`]: jdkObservation(home, 25, { osName: "Linux" }),
          },
          { "/usr/lib/jvm": ["jdk-25"] },
          probed,
        ),
      );
    expect(await discover(installation)).toHaveLength(1);
    expect(probed).toEqual([`${home}/bin/java`]);
    expect(
      await discover({
        ...installation,
        javaProbeFailure: {
          _tag: "GhidraJavaProbeFailure",
          code: "runtime_unavailable",
          detail: "Java command timed out",
          timeoutMs: 15_000,
        },
      }),
    ).toEqual([]);
    expect(probed).toHaveLength(1);
  });

  it("lists only macOS JDKs that installation admission would accept", async () => {
    const configured = "/Users/u/old/bin/java";
    const installation = await failedJavaInstallation(
      "darwin",
      "arm64",
      configured,
    );
    const temurin =
      "/Library/Java/JavaVirtualMachines/temurin-25.jdk/Contents/Home";
    const rosetta =
      "/Library/Java/JavaVirtualMachines/x64-25.jdk/Contents/Home";
    const nameless =
      "/Library/Java/JavaVirtualMachines/nameless-25.jdk/Contents/Home";
    const keg =
      "/opt/homebrew/opt/openjdk@26/libexec/openjdk.jdk/Contents/Home";
    const unversioned =
      "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home";
    const probed: string[] = [];
    const environment: Record<string, string> = {
      PATH: "/Users/u/old/bin:relative/bin",
      JDK_JAVA_OPTIONS: "-Xinvalid",
    };
    const host = candidateHost(
      {
        [`${configured}`]: jdkObservation("/Users/u/old", 17),
        [`${temurin}/bin/java`]: jdkObservation(temurin, 25),
        [`${rosetta}/bin/java`]: jdkObservation(rosetta, 25, {
          osArch: "x86_64",
        }),
        [`${nameless}/bin/java`]: (({ osName: _omitted, ...rest }) => rest)(
          jdkObservation(nameless, 25),
        ),
        [`${keg}/bin/java`]: jdkObservation(keg, 26),
        [`${unversioned}/bin/java`]: jdkObservation(unversioned, 27),
      },
      {
        "/Library/Java/JavaVirtualMachines": [
          "temurin-25.jdk",
          "x64-25.jdk",
          "nameless-25.jdk",
        ],
        "/opt/homebrew/opt": [
          ...Array.from(
            { length: 100 },
            (_, index) => `formula${String(index)}`,
          ),
          "openjdk@21",
          "openjdk@26",
        ],
      },
      probed,
    );
    const probeEnvironments: NodeJS.ProcessEnv[] = [];
    const probeJava = host.probeJava;

    const found = await discoverCompatibleGhidraJavaCandidates(
      installation,
      { environment, resourceOwner: inspectionResources.owner },
      {
        ...host,
        probeJava: (command, probeEnvironment, options) => {
          probeEnvironments.push(probeEnvironment);
          return probeJava(command, probeEnvironment, options);
        },
      },
    );

    expect(found).toEqual([
      { home: unversioned, version: "27.0.1", major: 27 },
      { home: keg, version: "26.0.1", major: 26 },
      { home: temurin, version: "25.0.1", major: 25 },
    ]);
    expect(probed).not.toContain(configured);
    expect(probed.some((command) => command.includes("openjdk@21"))).toBe(
      false,
    );
    expect(probeEnvironments.every((env) => env.JDK_JAVA_OPTIONS === "")).toBe(
      true,
    );
    expect(probeEnvironments.every((env) => env.JAVA_HOME === undefined)).toBe(
      true,
    );
  });
});

describe("discoverCompatibleGhidraJavaCandidates on Linux and Windows", () => {
  it("does not reprobe the Linux PATH JVM the installation already probed", async () => {
    const environment = { PATH: "/usr/bin" };
    const installation = await inspectGhidraInstallation(
      {
        resourceOwner: inspectionResources.owner,
        environment,
        platform: "linux",
        architecture: "x64",
        installDir: INSTALL,
      },
      {
        readText: () => "application.version=12.2\napplication.java.min=25\n",
        executable: () => true,
        probeJava: () => missingJavaProbe,
      },
    );
    expect(installation.javaCommand).toBe("/usr/bin/java");
    const probed: string[] = [];

    await expect(
      discoverCompatibleGhidraJavaCandidates(
        installation,
        { environment, resourceOwner: inspectionResources.owner },
        {
          ...candidateHost({}, {}, probed),
          executable: () => true,
        },
      ),
    ).resolves.toEqual([]);
    expect(probed).toEqual([]);
  });

  it("deduplicates Linux JVM aliases and rejects runtimes admission refuses", async () => {
    const installation = await failedJavaInstallation(
      "linux",
      "x64",
      "/opt/jdk-17/bin/java",
    );
    const linux = (
      home: string,
      overrides: Partial<GhidraJavaObservation> = {},
    ): GhidraJavaObservation =>
      jdkObservation(home, 25, {
        osArch: "amd64",
        osName: "Linux",
        ...overrides,
      });
    const probed: string[] = [];
    const found = await discoverCompatibleGhidraJavaCandidates(
      installation,
      { environment: {}, resourceOwner: inspectionResources.owner },
      candidateHost(
        {
          "/usr/lib/jvm/java-25-openjdk-amd64/bin/java": linux(
            "/usr/lib/jvm/java-25-openjdk-amd64",
          ),
          "/usr/lib/jvm/jre-25/bin/java": linux("/usr/lib/jvm/jre-25", {
            runtime: "jre",
          }),
          "/usr/lib/jvm/jdk-25-i386/bin/java": linux(
            "/usr/lib/jvm/jdk-25-i386",
            { bits: 32 },
          ),
        },
        {
          "/usr/lib/jvm": [
            "default-java",
            "java-25-openjdk-amd64",
            "jdk-25-i386",
            "jre-25",
          ],
        },
        probed,
        {
          "/usr/lib/jvm/default-java/bin/java":
            "/usr/lib/jvm/java-25-openjdk-amd64/bin/java",
        },
      ),
    );

    expect(found).toEqual([
      {
        home: "/usr/lib/jvm/java-25-openjdk-amd64",
        version: "25.0.1",
        major: 25,
      },
    ]);
    expect(probed).toEqual([
      "/usr/lib/jvm/default-java/bin/java",
      "/usr/lib/jvm/jdk-25-i386/bin/java",
      "/usr/lib/jvm/jre-25/bin/java",
    ]);
  });

  it("finds a compatible java.exe on the Windows PATH", async () => {
    const installation = await failedJavaInstallation(
      "win32",
      "x64",
      "C:\\jdk-17\\bin\\java.exe",
    );
    const home = "C:\\Program Files\\Java\\jdk-25";
    const found = await discoverCompatibleGhidraJavaCandidates(
      installation,
      {
        environment: { Path: `${home}\\bin;relative\\bin`, PATHEXT: ".EXE" },
        resourceOwner: inspectionResources.owner,
      },
      candidateHost(
        {
          [`${home}\\bin\\java.exe`]: jdkObservation(home, 25, {
            osArch: "amd64",
            osName: "Windows 11",
          }),
        },
        {},
        [],
      ),
    );

    expect(found).toEqual([{ home, version: "25.0.1", major: 25 }]);
  });
});

describe("discoverCompatibleGhidraJavaCandidates failures", () => {
  it("propagates cancellation observed by a failed candidate probe", async () => {
    const installation = await failedJavaInstallation(
      "linux",
      "x64",
      "/opt/jdk-17/bin/java",
    );
    const failure: GhidraJavaProbeFailure = {
      _tag: "GhidraJavaProbeFailure",
      code: "version_unresolved",
      detail: "invalid report",
    };
    Object.defineProperty(failure, "cancellation", {
      value: { reason: "caller stopped" },
    });
    const probed: string[] = [];

    await expect(
      discoverCompatibleGhidraJavaCandidates(
        installation,
        { environment: {}, resourceOwner: inspectionResources.owner },
        {
          ...candidateHost({}, { "/usr/lib/jvm": ["a", "b"] }, probed),
          executable: () => true,
          probeJava: (command) => {
            probed.push(command);
            return err(failure);
          },
        },
      ),
    ).rejects.toBeInstanceOf(AnalysisCancelledError);
    expect(probed).toEqual(["/usr/lib/jvm/a/bin/java"]);
  });

  it("stops with cancellation when the caller aborts between probes", async () => {
    const installation = await failedJavaInstallation(
      "linux",
      "x64",
      "/opt/jdk-17/bin/java",
    );
    const controller = new AbortController();
    const probed: string[] = [];
    await expect(
      discoverCompatibleGhidraJavaCandidates(
        installation,
        {
          environment: {},
          resourceOwner: inspectionResources.owner,
          signal: controller.signal,
        },
        {
          ...candidateHost({}, { "/usr/lib/jvm": ["a", "b"] }, probed),
          executable: () => true,
          probeJava: (command) => {
            probed.push(command);
            controller.abort(new Error("stop"));
            return missingJavaProbe;
          },
        },
      ),
    ).rejects.toBeInstanceOf(AnalysisCancelledError);
    expect(probed).toEqual(["/usr/lib/jvm/a/bin/java"]);
  });

  it("rethrows probe AnalysisErrors", async () => {
    const installation = await failedJavaInstallation(
      "linux",
      "x64",
      "/opt/jdk-17/bin/java",
    );
    const failure = cancelledBy("ghidra:java", carriedReason("probe cleanup"));
    await expect(
      discoverCompatibleGhidraJavaCandidates(
        installation,
        { environment: {}, resourceOwner: inspectionResources.owner },
        {
          ...candidateHost({}, { "/usr/lib/jvm": ["a"] }, []),
          executable: () => true,
          probeJava: () => err(failure),
        },
      ),
    ).rejects.toBe(failure);
  });

  it("does not search when the declared Java bounds are unresolved", async () => {
    const installation = await failedJavaInstallation(
      "linux",
      "x64",
      "/opt/jdk-17/bin/java",
      "application.version=12.2\n",
    );
    const probed: string[] = [];
    expect(installation.javaRequirement.unresolved).not.toBeNull();
    await expect(
      discoverCompatibleGhidraJavaCandidates(
        installation,
        { environment: {}, resourceOwner: inspectionResources.owner },
        {
          ...candidateHost({}, { "/usr/lib/jvm": ["a"] }, probed),
          executable: () => true,
        },
      ),
    ).resolves.toEqual([]);
    expect(probed).toEqual([]);
  });

  it("stops scanning remaining candidates when a candidate probe hits a process-observation failure", async () => {
    const installation = await failedJavaInstallation(
      "linux",
      "x64",
      "/opt/jdk-17/bin/java",
    );
    const probed: string[] = [];
    await expect(
      discoverCompatibleGhidraJavaCandidates(
        installation,
        { environment: {}, resourceOwner: inspectionResources.owner },
        {
          directoryEntries: (directory) =>
            directory === "/usr/lib/jvm" ? ["jdk-25", "jdk-26"] : [],
          executable: () => true,
          realpath: (target) => target,
          probeJava: (command) => {
            probed.push(command);
            return err({
              _tag: "GhidraJavaProbeFailure",
              code: "runtime_unavailable",
              detail: `Host process ownership observation failed (identity_snapshot_unavailable) before probing ${command}; Java was not executed.`,
              processErrorCode: "identity_snapshot_unavailable",
              processObservationFailure: {
                admissionCode: "identity_snapshot_unavailable",
              },
            });
          },
        },
      ),
    ).resolves.toEqual([]);
    expect(probed).toEqual(["/usr/lib/jvm/jdk-25/bin/java"]);
  });
});

describe("doctor Java candidate search", () => {
  it("does not search when configuration fails, even with readable Java bounds", async () => {
    const installDir = await simulatedInstallDirectory(
      "rea-ghidra-candidates-",
    );
    await mkdir(join(installDir, "Ghidra"), { recursive: true });
    await writeFile(
      join(installDir, "Ghidra", "application.properties"),
      verifiedGhidraApplicationProperties,
    );
    const discover = vi.spyOn(
      candidates,
      "discoverCompatibleGhidraJavaCandidates",
    );
    const inspected = await inspectSystemGhidraProvider(
      { GHIDRA_INSTALL_DIR: installDir, JAVA_HOME: "relative/jdk" },
      inspectionResources.owner,
      undefined,
      "linux",
    );
    expect(inspected.checks.map((check) => check.name)).toEqual([
      "configuration",
    ]);
    expect(discover).not.toHaveBeenCalled();
  });
});
