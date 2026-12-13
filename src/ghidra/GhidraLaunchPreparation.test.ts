import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { err, ok } from "../domain/result.js";
import {
  ghidraJavaLaunch,
  GhidraLaunchSupportError,
} from "./GhidraJavaLaunch.js";
import { GhidraLaunchPreparation } from "./GhidraLaunchPreparation.js";
import type { GhidraJavaObservation } from "./GhidraJavaProbe.js";
import {
  SUPPORTED_GHIDRA_JAVA_MAJOR,
  SUPPORTED_GHIDRA_VERSION,
} from "./GhidraReleasePolicy.js";
import { createTestArtifactResourceScope } from "../../tests/fixtures/artifactResourceScope.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

const probeOwner = () => createTestArtifactResourceScope().forCloseOwners();

const createFakeInstallAndJdk = async (
  root: string,
  name: string,
  options?: {
    readonly envvarsStdout?: string;
    readonly envvarsStderr?: string;
    readonly vmargsStdout?: string;
    readonly vmargsStderr?: string;
    readonly echoHomeRoot?: boolean;
    readonly mutateDuringLaunch?: string;
  },
) => {
  const installDir = join(root, `${name}-ghidra`);
  const javaHome = join(root, `${name}-jdk`);
  await mkdir(join(installDir, "Ghidra/Framework/Utility/lib"), {
    recursive: true,
  });
  await mkdir(join(installDir, "support"), { recursive: true });
  await mkdir(join(javaHome, "bin"), { recursive: true });

  const appProps = join(installDir, "Ghidra/application.properties");
  const launchProps = join(installDir, "support/launch.properties");
  const launchJar = join(installDir, "support/LaunchSupport.jar");
  const analyzeHeadless = join(installDir, "support/analyzeHeadless");
  const javaCommand = join(javaHome, "bin/java");
  const javacCommand = join(javaHome, "bin/javac");
  const releaseFile = join(javaHome, "release");
  const countFile = join(root, `${name}-count.txt`);

  await writeFile(
    appProps,
    `application.version=${SUPPORTED_GHIDRA_VERSION}\napplication.release.name=PUBLIC\napplication.java.min=${SUPPORTED_GHIDRA_JAVA_MAJOR}\n`,
  );
  await writeFile(launchProps, "VMARGS=-Dfile.encoding=UTF8\n");
  await writeFile(launchJar, "jar-bytes");
  await writeFile(analyzeHeadless, "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(javacCommand, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(
    releaseFile,
    `JAVA_VERSION="${SUPPORTED_GHIDRA_JAVA_MAJOR}.0.2"\n`,
  );

  const scriptBody = `const fs = require("node:fs");
const argv = process.argv.slice(2);
const mode = argv.at(-1);
fs.appendFileSync(${JSON.stringify(countFile)}, mode + "\\n");
if (${JSON.stringify(options?.mutateDuringLaunch ?? "")} !== "" && mode === "-envvars") {
  fs.appendFileSync(${JSON.stringify(options?.mutateDuringLaunch ?? "")}, "# mutated-mid-flight\\n");
}
if (mode === "-envvars") {
  const stderr = ${JSON.stringify(options?.envvarsStderr ?? "")};
  const extra = ${JSON.stringify(options?.echoHomeRoot === true)} ? " home=" + (process.env.HOME || "") : "";
  if (stderr !== "" || extra !== "") process.stderr.write(stderr + extra + "\\n");
  process.stdout.write(${JSON.stringify(options?.envvarsStdout ?? "GHIDRA_MAXMEM=2G\n")});
} else if (mode === "-vmargs") {
  const stderr = ${JSON.stringify(options?.vmargsStderr ?? "")};
  if (stderr !== "") process.stderr.write(stderr);
  process.stdout.write(${JSON.stringify(options?.vmargsStdout ?? "-Dfile.encoding=UTF8\n")});
} else {
  process.exit(64);
}
`;
  await writeFile(join(javaHome, "bin/java.cjs"), scriptBody);
  await writeFile(
    javaCommand,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "\${0%/*}/java.cjs" "$@"\n`,
    { mode: 0o755 },
  );

  const observation: GhidraJavaObservation = {
    version: `${SUPPORTED_GHIDRA_JAVA_MAJOR}.0.2`,
    major: SUPPORTED_GHIDRA_JAVA_MAJOR,
    home: javaHome,
    vmName: "OpenJDK 64-Bit Server VM",
    osArch: process.arch === "arm64" ? "aarch64" : "amd64",
    osName: process.platform === "darwin" ? "Mac OS X" : "Linux",
    bits: 64,
    runtime: "jdk",
  };

  return {
    installDir,
    javaHome,
    appProps,
    launchProps,
    launchJar,
    analyzeHeadless,
    javaCommand,
    javacCommand,
    releaseFile,
    countFile,
    observation,
  };
};

describe.skipIf(process.platform === "win32")("GhidraLaunchPreparation", () => {
  it("skips caching when files mutate in flight or clear runs before probe completion", async () => {
    const root = await createTestTempDirectory("rea-ghidra-prep-unit-");
    const fixture = await createFakeInstallAndJdk(root, "race");
    const preparation = new GhidraLaunchPreparation();
    let probeCalls = 0;

    // Mutate application.properties while the probe is running: result returns, not cached.
    const first = await preparation.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: {},
      probeOptions: { resourceOwner: probeOwner() },
      probe: async () => {
        probeCalls += 1;
        await writeFile(
          fixture.appProps,
          `application.version=${SUPPORTED_GHIDRA_VERSION}\napplication.release.name=PUBLIC\napplication.java.min=${SUPPORTED_GHIDRA_JAVA_MAJOR}\n# mid-flight\n`,
        );
        return ok(fixture.observation);
      },
    });
    expect(first.ok).toBe(true);
    expect(probeCalls).toBe(1);

    // Next call must re-probe and then cache once stable.
    const second = await preparation.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: {},
      probeOptions: { resourceOwner: probeOwner() },
      probe: async () => {
        probeCalls += 1;
        return ok(fixture.observation);
      },
    });
    expect(second.ok).toBe(true);
    expect(probeCalls).toBe(2);

    // Mutating the returned observation object must not corrupt the cached copy.
    if (second.ok) {
      (second.value as { version: string }).version = "mutated";
    }
    const third = await preparation.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: {},
      probeOptions: { resourceOwner: probeOwner() },
      probe: async () => {
        probeCalls += 1;
        return ok(fixture.observation);
      },
    });
    expect(probeCalls).toBe(2);
    expect(third.ok && third.value.version).toBe(
      `${SUPPORTED_GHIDRA_JAVA_MAJOR}.0.2`,
    );

    // Editing <javaHome>/release invalidates the cached Java observation.
    await writeFile(
      fixture.releaseFile,
      `JAVA_VERSION="${SUPPORTED_GHIDRA_JAVA_MAJOR}.0.3"\nIMPLEMENTOR="updated"\n`,
    );
    const fourth = await preparation.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: {},
      probeOptions: { resourceOwner: probeOwner() },
      probe: async () => {
        probeCalls += 1;
        return ok(fixture.observation);
      },
    });
    expect(fourth.ok).toBe(true);
    expect(probeCalls).toBe(3);

    // clear() while a probe is in flight prevents stale population.
    preparation.clear();
    const fifth = await preparation.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: {},
      probeOptions: { resourceOwner: probeOwner() },
      probe: async () => {
        probeCalls += 1;
        preparation.clear();
        return ok(fixture.observation);
      },
    });
    expect(fifth.ok).toBe(true);
    expect(probeCalls).toBe(4);

    await preparation.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: {},
      probeOptions: { resourceOwner: probeOwner() },
      probe: async () => {
        probeCalls += 1;
        return ok(fixture.observation);
      },
    });
    expect(probeCalls).toBe(5);
  });

  it.each([null, "caller stopped", new Error("caller stopped")] as const)(
    "preserves exact %s cancellation reason on cached Java and LaunchSupport hits without calling onStderr",
    async (reason) => {
      const root = await createTestTempDirectory("rea-ghidra-prep-cancel-");
      const fixture = await createFakeInstallAndJdk(root, "cancel", {
        envvarsStderr: "env-warn\n",
        vmargsStderr: "vm-warn\n",
      });
      const preparation = new GhidraLaunchPreparation();

      // Warm both caches.
      const warmedJava = await preparation.observeJava({
        platform: process.platform,
        installDir: fixture.installDir,
        applicationPropertiesPath: fixture.appProps,
        command: fixture.javaCommand,
        environment: {},
        probeOptions: { resourceOwner: probeOwner() },
        probe: () => ok(fixture.observation),
      });
      expect(warmedJava.ok).toBe(true);

      await ghidraJavaLaunch({
        platform: process.platform,
        analyzeHeadlessPath: fixture.analyzeHeadless,
        javaHome: fixture.javaHome,
        homeRoot: join(root, "home-1"),
        tempRoot: join(root, "tmp-1"),
        arguments: [],
        environment: {},
        onStderr: () => {},
        launchPreparation: preparation,
      });

      const controller = new AbortController();
      controller.abort(reason);

      const cancelledJava = await preparation.observeJava({
        platform: process.platform,
        installDir: fixture.installDir,
        applicationPropertiesPath: fixture.appProps,
        command: fixture.javaCommand,
        environment: {},
        probeOptions: {
          resourceOwner: probeOwner(),
          signal: controller.signal,
        },
        probe: () => {
          throw new Error("Should not execute probe when already aborted");
        },
      });
      expect(cancelledJava.ok).toBe(false);
      if (!cancelledJava.ok) {
        expect(cancelledJava.error).toBeInstanceOf(AnalysisCancelledError);
        if (cancelledJava.error instanceof AnalysisCancelledError) {
          expect(cancelledJava.error.cause).toBe(reason);
        }
      }

      const onStderr = vi.fn();
      let launchFailure: unknown;
      try {
        await ghidraJavaLaunch({
          platform: process.platform,
          analyzeHeadlessPath: fixture.analyzeHeadless,
          javaHome: fixture.javaHome,
          homeRoot: join(root, "home-2"),
          tempRoot: join(root, "tmp-2"),
          arguments: [],
          environment: {},
          signal: controller.signal,
          onStderr,
          launchPreparation: preparation,
        });
      } catch (cause: unknown) {
        launchFailure = cause;
      }
      expect(onStderr).not.toHaveBeenCalled();
      expect(launchFailure).toBeInstanceOf(GhidraLaunchSupportError);
      if (launchFailure instanceof GhidraLaunchSupportError) {
        expect(launchFailure.cancellation?.reason).toBe(reason);
      }
    },
  );

  it("applies per-session heap overrides on cache hits and skips caching session paths or mid-flight edits", async () => {
    const root = await createTestTempDirectory("rea-ghidra-prep-policy-");
    const fixture = await createFakeInstallAndJdk(root, "heap");
    const preparation = new GhidraLaunchPreparation();

    const first = await ghidraJavaLaunch({
      platform: process.platform,
      analyzeHeadlessPath: fixture.analyzeHeadless,
      javaHome: fixture.javaHome,
      homeRoot: join(root, "home-1"),
      tempRoot: join(root, "tmp-1"),
      arguments: [],
      environment: {},
      onStderr: () => {},
      launchPreparation: preparation,
    });
    expect(first.configuredMaxHeap).toEqual({
      value: "2G",
      source: "GHIDRA_MAXMEM",
    });

    const second = await ghidraJavaLaunch({
      platform: process.platform,
      analyzeHeadlessPath: fixture.analyzeHeadless,
      javaHome: fixture.javaHome,
      homeRoot: join(root, "home-2"),
      tempRoot: join(root, "tmp-2"),
      arguments: [],
      environment: { GHIDRA_HEADLESS_MAXMEM: "8G" },
      onStderr: () => {},
      launchPreparation: preparation,
    });
    expect(second.configuredMaxHeap).toEqual({
      value: "8G",
      source: "GHIDRA_HEADLESS_MAXMEM",
    });
    expect(second.arguments).toContain("-Xmx8G");
    const countAfterHit = (await readFile(fixture.countFile, "utf8"))
      .trim()
      .split("\n");
    expect(countAfterHit).toEqual(["-envvars", "-vmargs"]);

    // Non-empty JDK_JAVA_OPTIONS bypasses the cache without leaking across sessions.
    await ghidraJavaLaunch({
      platform: process.platform,
      analyzeHeadlessPath: fixture.analyzeHeadless,
      javaHome: fixture.javaHome,
      homeRoot: join(root, "home-3"),
      tempRoot: join(root, "tmp-3"),
      arguments: [],
      environment: { JDK_JAVA_OPTIONS: "-Dsession=3" },
      onStderr: () => {},
      launchPreparation: preparation,
    });
    const countAfterBypass = (await readFile(fixture.countFile, "utf8"))
      .trim()
      .split("\n");
    expect(countAfterBypass).toEqual([
      "-envvars",
      "-vmargs",
      "-envvars",
      "-vmargs",
    ]);

    // Helper output containing session homeRoot is never cached.
    const leaky = await createFakeInstallAndJdk(root, "leaky", {
      echoHomeRoot: true,
    });
    const stderrCalls: string[] = [];
    await ghidraJavaLaunch({
      platform: process.platform,
      analyzeHeadlessPath: leaky.analyzeHeadless,
      javaHome: leaky.javaHome,
      homeRoot: join(root, "unique-home-a"),
      tempRoot: join(root, "unique-tmp-a"),
      arguments: [],
      environment: { HOME: join(root, "unique-home-a") },
      onStderr: (_mode, stderr) => {
        if (stderr !== "") stderrCalls.push(stderr);
      },
      launchPreparation: preparation,
    });
    await ghidraJavaLaunch({
      platform: process.platform,
      analyzeHeadlessPath: leaky.analyzeHeadless,
      javaHome: leaky.javaHome,
      homeRoot: join(root, "unique-home-b"),
      tempRoot: join(root, "unique-tmp-b"),
      arguments: [],
      environment: { HOME: join(root, "unique-home-b") },
      onStderr: (_mode, stderr) => {
        if (stderr !== "") stderrCalls.push(stderr);
      },
      launchPreparation: preparation,
    });
    expect(stderrCalls[0]).toContain("unique-home-a");
    expect(stderrCalls[1]).toContain("unique-home-b");
    expect(stderrCalls[1]).not.toContain("unique-home-a");

    // Mid-flight launch.properties mutation prevents caching stale LaunchSupport output.
    const mutating = await createFakeInstallAndJdk(root, "mutating", {
      mutateDuringLaunch: join(
        root,
        "mutating-ghidra/support/launch.properties",
      ),
    });
    await ghidraJavaLaunch({
      platform: process.platform,
      analyzeHeadlessPath: mutating.analyzeHeadless,
      javaHome: mutating.javaHome,
      homeRoot: join(root, "m-home-1"),
      tempRoot: join(root, "m-tmp-1"),
      arguments: [],
      environment: {},
      onStderr: () => {},
      launchPreparation: preparation,
    });
    await ghidraJavaLaunch({
      platform: process.platform,
      analyzeHeadlessPath: mutating.analyzeHeadless,
      javaHome: mutating.javaHome,
      homeRoot: join(root, "m-home-2"),
      tempRoot: join(root, "m-tmp-2"),
      arguments: [],
      environment: {},
      onStderr: () => {},
      launchPreparation: preparation,
    });
    const mutatingCount = (await readFile(mutating.countFile, "utf8"))
      .trim()
      .split("\n");
    expect(mutatingCount).toEqual([
      "-envvars",
      "-vmargs",
      "-envvars",
      "-vmargs",
    ]);
  });

  it("bypasses caching for failed probes, non-host platforms, and relative commands, and evicts oldest entries beyond capacity", async () => {
    const root = await createTestTempDirectory("rea-ghidra-prep-bounds-");
    const fixture = await createFakeInstallAndJdk(root, "bounds");
    const preparation = new GhidraLaunchPreparation();

    // Failed Java probes, non-host platforms, and relative commands bypass caching.
    let failProbeCalls = 0;
    const failed = await preparation.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: {},
      probeOptions: { resourceOwner: probeOwner() },
      probe: () => {
        failProbeCalls += 1;
        return err({
          _tag: "GhidraJavaProbeFailure" as const,
          code: "runtime_unavailable" as const,
          detail: "broken",
        });
      },
    });
    expect(failed.ok).toBe(false);
    expect(failProbeCalls).toBe(1);

    let bypassedCalls = 0;
    for (const bypass of [
      { platform: "win32" as const, command: fixture.javaCommand },
      { platform: process.platform, command: "java" },
    ]) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await preparation.observeJava({
          platform: bypass.platform,
          installDir: fixture.installDir,
          applicationPropertiesPath: fixture.appProps,
          command: bypass.command,
          environment: {},
          probeOptions: { resourceOwner: probeOwner() },
          probe: () => {
            bypassedCalls += 1;
            return ok(fixture.observation);
          },
        });
        expect(result.ok).toBe(true);
      }
    }
    expect(bypassedCalls).toBe(4);

    // Bounded capacity evicts the oldest entry after > 8 distinct keys.
    const bounded = new GhidraLaunchPreparation();
    let boundedCalls = 0;
    for (let index = 0; index < 10; index += 1) {
      await bounded.observeJava({
        platform: process.platform,
        installDir: fixture.installDir,
        applicationPropertiesPath: fixture.appProps,
        command: fixture.javaCommand,
        environment: { JAVA_HOME: `/distinct-key-${String(index)}` },
        probeOptions: { resourceOwner: probeOwner() },
        probe: () => {
          boundedCalls += 1;
          return ok(fixture.observation);
        },
      });
    }
    expect(boundedCalls).toBe(10);
    // Entry 0 was evicted, so re-querying it runs probe again; entry 9 is still cached.
    await bounded.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: { JAVA_HOME: "/distinct-key-9" },
      probeOptions: { resourceOwner: probeOwner() },
      probe: () => {
        boundedCalls += 1;
        return ok(fixture.observation);
      },
    });
    expect(boundedCalls).toBe(10);
    await bounded.observeJava({
      platform: process.platform,
      installDir: fixture.installDir,
      applicationPropertiesPath: fixture.appProps,
      command: fixture.javaCommand,
      environment: { JAVA_HOME: "/distinct-key-0" },
      probeOptions: { resourceOwner: probeOwner() },
      probe: () => {
        boundedCalls += 1;
        return ok(fixture.observation);
      },
    });
    expect(boundedCalls).toBe(11);
  });
});
