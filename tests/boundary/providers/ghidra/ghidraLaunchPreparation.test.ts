import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmod,
  mkdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../../../src/config/parseConfig.js";
import {
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
} from "../../../../src/domain/analysisErrorCore.js";
import { elf } from "../../../../src/domain/binaryTarget.fixture.js";
import type { BinaryTarget } from "../../../../src/domain/binaryTargetTypes.js";
import { err, ok } from "../../../../src/domain/result.js";
import { isExecutableFileSync } from "../../../../src/filesystem/regularFileProbe.js";
import type { GhidraInstallationHost } from "../../../../src/ghidra/GhidraInstallation.js";
import { parseGhidraJavaOutput } from "../../../../src/ghidra/GhidraJavaProbe.js";
import {
  GhidraHeadlessLauncher,
  type GhidraLaunch,
  type GhidraLaunchSession,
} from "../../../../src/ghidra/GhidraLauncher.js";
import { GhidraProvider } from "../../../../src/ghidra/GhidraProvider.js";
import type { GhidraProviderClientFactory } from "../../../../src/ghidra/GhidraProviderClient.js";
import { GhidraSessionError } from "../../../../src/ghidra/GhidraSessionError.js";
import { GHIDRA_SESSION_CAPABILITIES } from "../../../../src/ghidra/GhidraSessionValues.js";
import {
  SUPPORTED_GHIDRA_JAVA_MAJOR,
  SUPPORTED_GHIDRA_VERSION,
} from "../../../../src/ghidra/GhidraReleasePolicy.js";
import { silentLogger } from "../../../../src/logger.js";
import {
  ExecFileOutputCancelledError,
  execFileOutput,
} from "../../../../src/process/ExecFileOutput.js";
import type {
  ProviderProcessHandle,
  SpawnedOwnedProviderProcess,
} from "../../../../src/process/ProviderProcess.js";
import { createTestArtifactResourceScope } from "../../../fixtures/artifactResourceScope.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

interface JavaInvocation {
  readonly kind: "probe" | "-envvars" | "-vmargs";
  readonly argv: readonly string[];
}

interface CapturedLaunch {
  readonly command: string;
  readonly arguments: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly launch: GhidraLaunch;
}

const nativeDecompilerDir = (): string => {
  const os = process.platform === "darwin" ? "mac" : "linux";
  const arch = process.arch === "arm64" ? "arm_64" : "x86_64";
  return `${os}_${arch}`;
};

const hostJavaOsName = (): string =>
  process.platform === "darwin" ? "Mac OS X" : "Linux";

const hostJavaOsArch = (): string =>
  process.arch === "arm64" ? "aarch64" : "amd64";

const fakeSpawnedProcess = (runId: string): SpawnedOwnedProviderProcess => {
  const handle: ProviderProcessHandle = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdout: null,
    stdin: null,
    stderr: null,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  return {
    process: handle,
    ownership: { runId, leaderPid: 4242, processGroupId: 4242 },
  };
};

const createFakeJavaScript = (
  logPath: string,
  javaHome: string,
  failFile: string,
): string => `const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const failKind = fs.existsSync(${JSON.stringify(failFile)})
  ? fs.readFileSync(${JSON.stringify(failFile)}, "utf8").trim()
  : "";

if (argv.includes("-XshowSettings:properties")) {
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ kind: "probe", argv }) + "\\n");
  if (failKind === "probe") {
    process.stderr.write("simulated java probe failure\\n");
    process.exit(2);
  }
  process.stderr.write([
    "Property settings:",
    "    java.home = ${javaHome}",
    "    java.version = ${SUPPORTED_GHIDRA_JAVA_MAJOR}.0.2",
    "    java.vm.name = OpenJDK 64-Bit Server VM",
    "    os.arch = ${hostJavaOsArch()}",
    "    os.name = ${hostJavaOsName()}",
    "    sun.arch.data.model = 64",
    "",
  ].join("\\n"));
  process.exit(0);
}

const mode = argv.at(-1);
if (mode !== "-envvars" && mode !== "-vmargs") process.exit(64);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ kind: mode, argv }) + "\\n");
if (failKind === mode) {
  process.stderr.write("simulated LaunchSupport failure " + mode + "\\n");
  process.exit(3);
}
const installRoot = argv.at(-2);
const launchPropsPath = path.join(installRoot, "support", "launch.properties");
const lines = fs.existsSync(launchPropsPath)
  ? fs.readFileSync(launchPropsPath, "utf8").split(/\\r?\\n/u)
  : [];
for (const line of lines) {
  if (mode === "-envvars" && line.startsWith("ENV=")) {
    process.stdout.write(line.slice(4) + "\\n");
  } else if (mode === "-vmargs" && line.startsWith("VMARG=")) {
    process.stdout.write(line.slice(6) + "\\n");
  } else if (line.startsWith("STDERR=")) {
    process.stderr.write(mode + ": " + line.slice(7) + "\\n");
  }
}
`;

const createFakeJavaWrapper = (tag = "v1"): string =>
  `#!/bin/sh\n# ${tag}\nexec ${JSON.stringify(process.execPath)} "\${0%/*}/java.cjs" "$@"\n`;

const createInstallationFixture = async (
  root: string,
  name: string,
  options: {
    readonly logPath: string;
    readonly failFile: string;
    readonly launchProperties?: string;
    readonly appProperties?: string;
  },
) => {
  const installDir = join(root, `${name}-ghidra`);
  const javaHome = join(root, `${name}-jdk`);
  const decompilerPath = join(
    installDir,
    "Ghidra/Features/Decompiler/os",
    nativeDecompilerDir(),
    "decompile",
  );
  for (const directory of [
    join(installDir, "Ghidra/Framework/Utility/lib"),
    join(installDir, "support"),
    join(installDir, "Ghidra/Features/Decompiler/os", nativeDecompilerDir()),
    join(javaHome, "bin"),
  ]) {
    await mkdir(directory, { recursive: true });
  }
  const appPropertiesPath = join(installDir, "Ghidra/application.properties");
  const launchPropertiesPath = join(installDir, "support/launch.properties");
  const launchSupportJarPath = join(installDir, "support/LaunchSupport.jar");
  const javaCommand = join(javaHome, "bin/java");
  const javacCommand = join(javaHome, "bin/javac");
  await writeFile(
    appPropertiesPath,
    options.appProperties ??
      `application.version=${SUPPORTED_GHIDRA_VERSION}\napplication.release.name=PUBLIC\napplication.java.min=${SUPPORTED_GHIDRA_JAVA_MAJOR}\n`,
  );
  await writeFile(
    launchPropertiesPath,
    options.launchProperties ??
      "ENV=GHIDRA_MAXMEM=3G\nVMARG=-Dfile.encoding=UTF8\nSTDERR=warning token-a token-b\n",
  );
  await writeFile(launchSupportJarPath, "jar-v1");
  await writeFile(
    join(installDir, "Ghidra/Framework/Utility/lib/Utility.jar"),
    "utility-jar",
  );
  await writeFile(join(installDir, "support/analyzeHeadless"), "#!/bin/sh\n", {
    mode: 0o755,
  });
  await writeFile(decompilerPath, "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(
    join(javaHome, "bin/java.cjs"),
    createFakeJavaScript(options.logPath, javaHome, options.failFile),
  );
  await writeFile(javaCommand, createFakeJavaWrapper("v1"), { mode: 0o755 });
  await writeFile(javacCommand, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(
    join(javaHome, "release"),
    `JAVA_VERSION="${SUPPORTED_GHIDRA_JAVA_MAJOR}.0.2"\n`,
  );
  return {
    installDir,
    javaHome,
    appPropertiesPath,
    launchPropertiesPath,
    launchSupportJarPath,
    javaCommand,
    javacCommand,
  };
};

const readInvocations = async (logPath: string): Promise<JavaInvocation[]> => {
  try {
    const raw = await readFile(logPath, "utf8");
    return raw
      .split(/\r?\n/u)
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as JavaInvocation);
  } catch {
    return [];
  }
};

const createDiskInstallationHost = (): GhidraInstallationHost => ({
  platform: process.platform,
  architecture: process.arch,
  readText: async (path) => {
    try {
      return await readFile(path, "utf8");
    } catch {
      return undefined;
    }
  },
  executable: isExecutableFileSync,
  probeJava: async (command, environment, options) => {
    try {
      const output = await execFileOutput(
        command,
        ["-XshowSettings:properties", "-version"],
        {
          env: environment,
          stopSignal: "SIGTERM",
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      const parsed = parseGhidraJavaOutput(command, {
        stdout: {
          text: output.stdout,
          bytes: Buffer.byteLength(output.stdout),
          observedBytes: Buffer.byteLength(output.stdout),
        },
        stderr: {
          text: output.stderr,
          bytes: Buffer.byteLength(output.stderr),
          observedBytes: Buffer.byteLength(output.stderr),
        },
        exitCode: 0,
        signal: null,
      });
      return parsed;
    } catch (cause: unknown) {
      if (cause instanceof ExecFileOutputCancelledError) {
        return err(cancelledBy("ghidra:java", carriedReason(cause.cause)));
      }
      return err({
        _tag: "GhidraJavaProbeFailure",
        code: "runtime_unavailable",
        detail: cause instanceof Error ? cause.message : String(cause),
      });
    }
  },
});

const createElfTarget = async (
  root: string,
  name: string,
  marker: number,
): Promise<BinaryTarget> => {
  const targetPath = join(root, name);
  const bytes = Buffer.concat([elf(2, 1, 62), Buffer.from([marker])]);
  await writeFile(targetPath, bytes);
  return {
    path: targetPath,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    kind: "executable",
    format: "elf",
    architecture: "x86_64",
    availableArchitectures: ["x86_64"],
  };
};

const createProviderHarness = (options: {
  readonly installDir: string;
  readonly javaHome: string;
  readonly root: string;
  readonly environment?: NodeJS.ProcessEnv;
}) => {
  const config = parseConfig({
    GHIDRA_INSTALL_DIR: options.installDir,
    JAVA_HOME: options.javaHome,
  });
  if (!config.ok) throw config.error;
  const launches: CapturedLaunch[] = [];
  let sessionCounter = 0;

  const clientFactory: GhidraProviderClientFactory = (clientOptions) => {
    const headlessLauncher = clientOptions.launcher;
    if (!(headlessLauncher instanceof GhidraHeadlessLauncher)) {
      throw new Error("Expected GhidraHeadlessLauncher");
    }
    const runId = randomUUID();
    const sessionInfo = {
      name: "REA Ghidra bridge" as const,
      run_id: runId,
      profile_digest: clientOptions.profileDigest,
      provider: {
        id: "ghidra" as const,
        version: clientOptions.providerVersion,
      },
      read_only: false as const,
      analysis_complete: true,
      analysis_timed_out: false,
      capabilities: [...GHIDRA_SESSION_CAPABILITIES],
      target: {
        name: "fixture",
        language_id: "x86:LE:64:default",
        compiler_spec_id: "gcc",
        image_base: "0x1000",
        default_address_space: "ram",
        sha256: clientOptions.targetSha256,
      },
    };
    return {
      start: async (startSignal) => {
        sessionCounter += 1;
        const runtimeRoot = join(options.root, `session-${sessionCounter}`);
        await mkdir(runtimeRoot, { recursive: true });
        const session: GhidraLaunchSession = {
          runtimeRoot,
          transport: "unix-socket",
          endpointPath: join(runtimeRoot, "bridge.sock"),
          token: sessionCounter === 1 ? "token-a" : "token-b",
          runId,
          targetPath: clientOptions.targetPath,
          targetSha256: clientOptions.targetSha256,
          providerVersion: clientOptions.providerVersion,
          profileDigest: clientOptions.profileDigest,
        };
        let capturedSpawn:
          | {
              readonly command: string;
              readonly arguments: readonly string[];
              readonly env: NodeJS.ProcessEnv;
            }
          | undefined;
        const wrappedLauncher = new GhidraHeadlessLauncher({
          ...headlessLauncher.options,
          spawnProcess: async (spawnOptions) => {
            capturedSpawn = {
              command: spawnOptions.command,
              arguments: [...spawnOptions.arguments],
              env: { ...spawnOptions.env },
            };
            return fakeSpawnedProcess(spawnOptions.runId);
          },
        });
        const launched = await wrappedLauncher.launch(session, {
          resourceScope: createTestArtifactResourceScope(),
          ...(startSignal === undefined ? {} : { signal: startSignal }),
        });
        if (!launched.ok) {
          return err(
            new GhidraSessionError(
              launched.error instanceof AnalysisCancelledError
                ? "cancelled"
                : "start",
              launched.error.message,
              {},
              { cause: launched.error },
            ),
          );
        }
        if (capturedSpawn === undefined) {
          throw new Error("Expected spawnProcess to be called");
        }
        launches.push({ ...capturedSpawn, launch: launched.value });
        return ok(sessionInfo);
      },
      callTool: async () => ok(sessionInfo),
      close: async () => ok(null),
    };
  };

  const provider = new GhidraProvider(
    config.value,
    silentLogger,
    options.environment ?? {},
    createDiskInstallationHost(),
    clientFactory,
  );

  const launchTarget = async (target: BinaryTarget, signal?: AbortSignal) => {
    const resolved = await provider.resolveAnalysisProfile(
      target,
      signal === undefined ? {} : { signal },
    );
    if (!resolved.ok) return resolved;
    if (
      resolved.value.profile === null ||
      resolved.value.createClient === undefined
    ) {
      throw new Error(
        "Expected resolved Ghidra profile and bound client factory",
      );
    }
    const client = resolved.value.createClient(target, resolved.value.profile);
    try {
      return await client.execute(
        "health",
        {},
        signal === undefined ? undefined : { signal },
      );
    } finally {
      await client.close();
    }
  };

  return { provider, launches, launchTarget };
};

describe.skipIf(process.platform === "win32")(
  "Ghidra installation-scoped launch preparation",
  () => {
    it("reuses validated Java and LaunchSupport observations across inspections and sessions while isolating per-session runtime state", async () => {
      const root = await createTestTempDirectory("rea-ghidra-launch-prep-");
      const logPath = join(root, "invocations.jsonl");
      const failFile = join(root, "fail.txt");
      const fixture = await createInstallationFixture(root, "primary", {
        logPath,
        failFile,
      });
      const targetA = await createElfTarget(root, "a.elf", 1);
      const targetB = await createElfTarget(root, "b.elf", 2);
      const { provider, launches, launchTarget } = createProviderHarness({
        installDir: fixture.installDir,
        javaHome: fixture.javaHome,
        root,
      });

      const availability = await provider.inspectAvailability();
      expect(availability).toMatchObject({ status: "available" });
      const firstResult = await launchTarget(targetA);
      if (!firstResult.ok) throw firstResult.error;
      const secondResult = await launchTarget(targetB);
      if (!secondResult.ok) throw secondResult.error;

      const invocations = await readInvocations(logPath);
      expect(invocations.filter((item) => item.kind === "probe")).toHaveLength(
        1,
      );
      expect(
        invocations.filter((item) => item.kind === "-envvars"),
      ).toHaveLength(1);
      expect(
        invocations.filter((item) => item.kind === "-vmargs"),
      ).toHaveLength(1);

      expect(launches).toHaveLength(2);
      const [first, second] = launches;
      if (first === undefined || second === undefined) {
        throw new Error("Expected two captured launches");
      }
      expect(first.arguments).toContain("-Dfile.encoding=UTF8");
      expect(second.arguments).toContain("-Dfile.encoding=UTF8");
      expect(first.arguments).toContain("-Xmx3G");
      expect(second.arguments).toContain("-Xmx3G");
      expect(first.env.HOME).not.toBe(second.env.HOME);
      expect(first.env.TMPDIR).not.toBe(second.env.TMPDIR);
      expect(first.arguments).toContain(`-Duser.home=${first.env.HOME}`);
      expect(second.arguments).toContain(`-Duser.home=${second.env.HOME}`);
      expect(first.launch.launchSupport).toEqual([
        expect.objectContaining({
          mode: "-envvars",
          stderr: "-envvars: warning [REDACTED] token-b\n",
        }),
        expect.objectContaining({
          mode: "-vmargs",
          stderr: "-vmargs: warning [REDACTED] token-b\n",
        }),
      ]);
      expect(second.launch.launchSupport).toEqual([
        expect.objectContaining({
          mode: "-envvars",
          stderr: "-envvars: warning token-a [REDACTED]\n",
        }),
        expect.objectContaining({
          mode: "-vmargs",
          stderr: "-vmargs: warning token-a [REDACTED]\n",
        }),
      ]);
    });

    it("invalidates cached Java and LaunchSupport observations when installation files, LaunchSupport.jar, java, or javac change", async () => {
      const root = await createTestTempDirectory("rea-ghidra-launch-inval-");
      const logPath = join(root, "invocations.jsonl");
      const failFile = join(root, "fail.txt");
      const fixture = await createInstallationFixture(root, "primary", {
        logPath,
        failFile,
      });
      const target = await createElfTarget(root, "sample.elf", 3);
      const { provider, launches, launchTarget } = createProviderHarness({
        installDir: fixture.installDir,
        javaHome: fixture.javaHome,
        root,
      });

      expect((await launchTarget(target)).ok).toBe(true);
      expect((await readInvocations(logPath)).map((i) => i.kind)).toEqual([
        "probe",
        "-envvars",
        "-vmargs",
      ]);

      // Updating launch.properties invalidates both Java and LaunchSupport preparation.
      await writeFile(
        fixture.launchPropertiesPath,
        "ENV=GHIDRA_MAXMEM=4G\nVMARG=-Dfile.encoding=UTF8\nVMARG=-XX:+UseG1GC\n",
      );
      expect((await launchTarget(target)).ok).toBe(true);
      expect(launches.at(-1)?.arguments).toContain("-Xmx4G");
      expect(launches.at(-1)?.arguments).toContain("-XX:+UseG1GC");
      const afterLaunchProps = await readInvocations(logPath);
      expect(afterLaunchProps.filter((i) => i.kind === "probe")).toHaveLength(
        2,
      );
      expect(
        afterLaunchProps.filter((i) => i.kind === "-envvars"),
      ).toHaveLength(2);
      expect(afterLaunchProps.filter((i) => i.kind === "-vmargs")).toHaveLength(
        2,
      );

      // Updating LaunchSupport.jar invalidates LaunchSupport without forcing a new Java probe.
      await writeFile(fixture.launchSupportJarPath, "jar-v2-updated");
      expect((await launchTarget(target)).ok).toBe(true);
      const afterJar = await readInvocations(logPath);
      expect(afterJar.filter((i) => i.kind === "probe")).toHaveLength(2);
      expect(afterJar.filter((i) => i.kind === "-envvars")).toHaveLength(3);
      expect(afterJar.filter((i) => i.kind === "-vmargs")).toHaveLength(3);

      // Updating application.properties invalidates both Java and LaunchSupport.
      await writeFile(
        fixture.appPropertiesPath,
        `application.version=${SUPPORTED_GHIDRA_VERSION}\napplication.release.name=PUBLIC\napplication.java.min=${SUPPORTED_GHIDRA_JAVA_MAJOR}\n# refreshed\n`,
      );
      expect((await launchTarget(target)).ok).toBe(true);
      const afterAppProps = await readInvocations(logPath);
      expect(afterAppProps.filter((i) => i.kind === "probe")).toHaveLength(3);
      expect(afterAppProps.filter((i) => i.kind === "-envvars")).toHaveLength(
        4,
      );

      // Replacing bin/java invalidates both Java and LaunchSupport.
      await writeFile(
        fixture.javaCommand,
        createFakeJavaWrapper("v2-updated"),
        {
          mode: 0o755,
        },
      );
      expect((await launchTarget(target)).ok).toBe(true);
      const afterJava = await readInvocations(logPath);
      expect(afterJava.filter((i) => i.kind === "probe")).toHaveLength(4);
      expect(afterJava.filter((i) => i.kind === "-envvars")).toHaveLength(5);

      // Removing bin/javac invalidates the cached JDK observation and reports JRE-only unavailability.
      await unlink(fixture.javacCommand);
      const afterJavacRemoved = await provider.inspectAvailability();
      expect(afterJavacRemoved.status).toBe("unavailable");
      expect(
        (await readInvocations(logPath)).filter((i) => i.kind === "probe"),
      ).toHaveLength(5);
    });

    it("clears cached preparation on closeOwnedResources and never caches failures", async () => {
      const root = await createTestTempDirectory("rea-ghidra-launch-close-");
      const logPath = join(root, "invocations.jsonl");
      const failFile = join(root, "fail.txt");
      const fixture = await createInstallationFixture(root, "primary", {
        logPath,
        failFile,
      });
      const target = await createElfTarget(root, "sample.elf", 4);
      const { provider, launchTarget } = createProviderHarness({
        installDir: fixture.installDir,
        javaHome: fixture.javaHome,
        root,
      });

      // Transient Java probe failure must not be cached.
      await writeFile(failFile, "probe");
      expect((await provider.inspectAvailability()).status).toBe("unavailable");
      await rm(failFile);
      expect((await provider.inspectAvailability()).status).toBe("available");

      // Transient LaunchSupport failure must not be cached.
      await writeFile(failFile, "-vmargs");
      expect((await launchTarget(target)).ok).toBe(false);
      await rm(failFile);
      expect((await launchTarget(target)).ok).toBe(true);

      const beforeClose = await readInvocations(logPath);
      const probesBeforeClose = beforeClose.filter(
        (i) => i.kind === "probe",
      ).length;
      const envBeforeClose = beforeClose.filter(
        (i) => i.kind === "-envvars",
      ).length;

      expect((await provider.closeOwnedResources()).ok).toBe(true);
      expect((await launchTarget(target)).ok).toBe(true);

      const afterClose = await readInvocations(logPath);
      expect(afterClose.filter((i) => i.kind === "probe")).toHaveLength(
        probesBeforeClose + 1,
      );
      expect(afterClose.filter((i) => i.kind === "-envvars")).toHaveLength(
        envBeforeClose + 1,
      );
    });

    it("keeps JDK_JAVA_OPTIONS @argfile snapshots fresh per launch and respects symlink retargeting", async () => {
      const root = await createTestTempDirectory("rea-ghidra-launch-argfile-");
      const logPath = join(root, "invocations.jsonl");
      const failFile = join(root, "fail.txt");
      const argfilePath = join(root, "extra.args");
      await writeFile(argfilePath, "-Dnote=first\n");
      const firstInstall = await createInstallationFixture(root, "first", {
        logPath,
        failFile,
        launchProperties: `ENV=JDK_JAVA_OPTIONS=@${argfilePath}\nVMARG=-Dfile.encoding=UTF8\n`,
      });
      const target = await createElfTarget(root, "sample.elf", 5);
      const argfileHarness = createProviderHarness({
        installDir: firstInstall.installDir,
        javaHome: firstInstall.javaHome,
        root: join(root, "argfile-runs"),
      });

      expect((await argfileHarness.launchTarget(target)).ok).toBe(true);
      // Modify the argfile to a forbidden platform override; the next launch must inspect it freshly and reject it.
      await writeFile(argfilePath, "-Dos.arch=tampered\n");
      expect((await argfileHarness.launchTarget(target)).ok).toBe(false);

      // Symlinked installDir/javaHome caches across launches and invalidates when retargeted.
      const secondInstall = await createInstallationFixture(root, "second", {
        logPath,
        failFile,
        launchProperties: "ENV=GHIDRA_MAXMEM=5G\nVMARG=-Dfile.encoding=UTF8\n",
      });
      const thirdInstall = await createInstallationFixture(root, "third", {
        logPath,
        failFile,
        launchProperties: "ENV=GHIDRA_MAXMEM=6G\nVMARG=-Dfile.encoding=UTF8\n",
      });
      const installLink = join(root, "current-ghidra");
      await symlink(secondInstall.installDir, installLink);
      const symlinkHarness = createProviderHarness({
        installDir: installLink,
        javaHome: secondInstall.javaHome,
        root: join(root, "symlink-runs"),
      });
      expect((await symlinkHarness.launchTarget(target)).ok).toBe(true);
      expect((await symlinkHarness.launchTarget(target)).ok).toBe(true);
      expect(symlinkHarness.launches.at(-1)?.arguments).toContain("-Xmx5G");
      const beforeRetarget = (await readInvocations(logPath)).filter(
        (i) => i.kind === "-envvars",
      ).length;

      await unlink(installLink);
      await symlink(thirdInstall.installDir, installLink);
      expect((await symlinkHarness.launchTarget(target)).ok).toBe(true);
      expect(symlinkHarness.launches.at(-1)?.arguments).toContain("-Xmx6G");
      expect(
        (await readInvocations(logPath)).filter((i) => i.kind === "-envvars"),
      ).toHaveLength(beforeRetarget + 1);

      // Clearing + chmod -x on javac re-probes cleanly too.
      await chmod(secondInstall.javacCommand, 0o644);
      expect((await symlinkHarness.provider.inspectAvailability()).status).toBe(
        "unavailable",
      );
    });
  },
);
