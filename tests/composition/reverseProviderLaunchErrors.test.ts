import { spawnFailure } from "../support/process/spawnFailure.js";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as processOutput from "../../src/process/ExecFileOutput.js";
import { OwnedCommandFailure } from "../../src/process/OwnedCommand.js";
import {
  DarwinProcessOwnershipInspectionError,
  type DarwinCompilerOutcome,
} from "../../src/process/DarwinProcessRunTokenReader.js";
import {
  DARWIN_PROCESS_OWNERSHIP_REMEDIATION,
  LINUX_PROCESS_OWNERSHIP_REMEDIATION,
  LinuxOwnedProcessPrerequisiteError,
  createSystemProcessOwnershipHost,
  processOwnershipAdmissionRecovery,
  systemProcessOwnershipHost,
} from "../../src/process/ProcessOwnershipObservation.js";
import { ProcessAdmissionError } from "../../src/process/ProcessAdmissionError.js";
import {
  WindowsNativeAuthorityUnavailableError,
  type WindowsNativeAuthority,
} from "../../src/windows/WindowsNativeLoader.js";
import { WindowsOwnedProcess } from "../../src/windows/WindowsOwnedProcess.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisTimeoutError,
} from "../../src/domain/analysisErrorCore.js";
import {
  primaryAnalysisError,
  type AnalysisError,
} from "../../src/domain/analysisErrorBase.js";
import type { Result } from "../../src/domain/result.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import {
  createArtifact,
  providerSnapshot,
} from "../support/reverseEngineeringCompositionFixtures.js";
import { TestReverseEngineeringService } from "../support/reverseEngineeringService.js";
import { createDeferred } from "../fixtures/binarySession.js";
import { awaitAcknowledgement } from "../fixtures/lifecycleAcknowledgement.js";

const ownedArtifact = async () => {
  const artifact = await createArtifact();
  onTestFinished(() =>
    rm(artifact.directory, { recursive: true, force: true }),
  );
  return artifact;
};
const launchService = (
  ...options: ConstructorParameters<typeof TestReverseEngineeringService>
) => {
  const service = new TestReverseEngineeringService(...options);
  onTestFinished(() => service.close());
  return service;
};
type LaunchOptions = ConstructorParameters<
  typeof TestReverseEngineeringService
>[0];
const TOOLS = {
  objdump: {
    setting: "REA_OBJDUMP_COMMAND",
    providerId: "objdump.command",
    operation: "inspect_with_objdump",
  },
  rizin: {
    setting: "REA_RIZIN_COMMAND",
    providerId: "rizin",
    operation: "execute_rizin_command",
  },
} as const;
type Tool = keyof typeof TOOLS;

const configuredTool = async (tool: Tool, options: LaunchOptions = {}) => {
  const { directory, path } = await ownedArtifact();
  const command = resolve(directory, "apps", `configured-${tool}`);
  const service = launchService({
    environment: { [TOOLS[tool].setting]: command },
    ...options,
  });
  const run = (input: object = { operation: "architectures" }) =>
    tool === "objdump"
      ? service.inspectWithObjdump(input)
      : service.executeRizinCommand({ path, command: "iI" });
  return { command, path, service, run };
};
const refusalOf = (result: Result<unknown, AnalysisError>) => {
  if (result.ok) throw new Error("Expected a launch failure");
  const projected = projectAnalysisError(result.error);
  return {
    error: result.error,
    projected,
    remediation: projected.remediation.action,
  };
};
const refusedLaunch = async (tool: Tool, options?: LaunchOptions) => {
  const { command, service, run } = await configuredTool(tool, options);
  return {
    ...refusalOf(await run()),
    command,
    launchFailures: service.observedLaunchFailures(),
  };
};
const rejectWith = (error: Error) => ({
  runOwned: async () => {
    throw error;
  },
});
const rejectOwnership = (
  phase: "captureBaseline" | "prepare",
  error: Error,
) => {
  vi.spyOn(systemProcessOwnershipHost, phase).mockRejectedValue(error);
};
const missingPs = () =>
  Object.assign(new Error("spawn ps ENOENT"), {
    code: "ENOENT",
    path: "ps",
    syscall: "spawn ps",
  });
const recordedLaunchFailure = (tool: Tool, command: string) => ({
  [TOOLS[tool].operation]: {
    reason: expect.stringContaining(command),
    remediation: expect.stringContaining(TOOLS[tool].setting),
  },
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(["ENOENT", "EACCES", "EPERM", "ENOTDIR", "EIO"] as const)(
  "preserves provider-launch %s and executable recovery independently of target admission",
  async (code) => {
    let hostFailure: Error | undefined;
    const { command, path, run } = await configuredTool("objdump", {
      runOwned: async () => {
        throw hostFailure;
      },
    });
    hostFailure = spawnFailure(code, command);
    for (const input of [
      { operation: "architectures" },
      { path, operation: "file_headers" },
    ]) {
      const { projected, remediation } = refusalOf(await run(input));
      expect(projected).toMatchObject({
        code: "capability_unavailable",
        retryable: false,
        details: {
          provider_id: "objdump.command",
          diagnostics: {
            boundary: "provider-launch",
            command,
            system_code: code,
            syscall: `spawn ${command}`,
          },
        },
      });
      expect(projected.message).toContain(command);
      expect(projected.message).toContain(
        code === "EIO" ? `EIO from spawn ${command}` : code,
      );
      expect(remediation).toContain("REA_OBJDUMP_COMMAND");
      expect(remediation).toContain("execute permission");
      expect(remediation).not.toContain("another target");
    }
  },
);

const CAPACITY_CODES = ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"] as const;
const expectHostCapacity = (
  { projected, remediation }: ReturnType<typeof refusalOf>,
  tool: Tool,
  code: string,
) => {
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: true,
    details: {
      resource: "capacity",
      diagnostics: { boundary: "host-capacity", system_code: code },
    },
  });
  expect(projected.message).toContain(code);
  expect(remediation).toContain(code);
  expect(remediation).toContain(TOOLS[tool].setting);
};

it.each(CAPACITY_CODES)(
  "treats host capacity spawn failure %s as retryable without recording a launch failure",
  async (code) => {
    for (const tool of ["objdump", "rizin"] as const) {
      let hostFailure: Error | undefined;
      const { command, path, run, service } = await configuredTool(tool, {
        runOwned: async () => {
          throw hostFailure;
        },
      });
      hostFailure = spawnFailure(code, command);
      for (const input of [undefined, { path, operation: "file_headers" }]) {
        const refusal = refusalOf(await run(input));
        expectHostCapacity(refusal, tool, code);
        expect(refusal.projected.details).toMatchObject({
          reported_limits: { spawn_error: code, command },
          diagnostics: { command },
        });
      }
      expect(service.observedLaunchFailures()).toEqual({});
    }
  },
);

it.each(CAPACITY_CODES)(
  "treats host capacity failure %s during ownership preparation as retryable without recording a launch failure",
  async (code) => {
    const hostFailure = spawnFailure(code, "/bin/ps");
    for (const error of [
      hostFailure,
      new LinuxOwnedProcessPrerequisiteError(hostFailure),
    ]) {
      rejectOwnership("prepare", error);
      const refusal = await refusedLaunch("objdump");
      expectHostCapacity(refusal, "objdump", code);
      expect(refusal.launchFailures).toEqual({});
    }
  },
);

const ownershipFailure = (diagnostics: object = {}) => ({
  code: "capability_unavailable",
  details: {
    provider_id: "process-ownership",
    diagnostics: { boundary: "process-ownership", ...diagnostics },
  },
});

it("preserves missing Linux ps prerequisite error without blaming configured command", async () => {
  rejectOwnership(
    "prepare",
    new LinuxOwnedProcessPrerequisiteError(missingPs()),
  );
  const { projected, remediation, launchFailures } =
    await refusedLaunch("objdump");
  expect(projected).toMatchObject(ownershipFailure());
  expect(projected.message).toContain("procps-compatible ps");
  expect(remediation).toContain(LINUX_PROCESS_OWNERSHIP_REMEDIATION);
  expect(remediation).not.toContain("REA_OBJDUMP_COMMAND");
  expect(launchFailures).toEqual({});
});

const helperCleanupFailure = new AnalysisCapabilityUnavailableError(
  "process-ownership",
  "close_binary",
  "staging cleanup failed",
  { cleanup: { reason: "rmdir failed", resources: ["/tmp/helper"] } },
);

it("preserves Darwin process ownership inspection preparation error without blaming objdump command", async () => {
  const compilerOutcome: DarwinCompilerOutcome = {
    outcome: "exited",
    code: 1,
    signal: null,
    stderr:
      "xcrun: error: unable to find utility 'swiftc', not a developer tool or in PATH",
    stderrTruncated: false,
    outputTruncated: false,
    killed: false,
  };
  rejectOwnership(
    "prepare",
    new DarwinProcessOwnershipInspectionError(
      "Swift compiler failed to build process reader helper",
      { compilerOutcome },
    ),
  );
  const { error, projected, remediation, launchFailures } =
    await refusedLaunch("objdump");
  expect(projected).toMatchObject(ownershipFailure());
  expect(error.diagnostics).toMatchObject({
    boundary: "process-ownership",
    stage: "ownership_preparation",
    compiler_outcome: { outcome: "exited", code: 1 },
  });
  expect(projected.message).toContain("Swift compiler failed");
  expect(remediation).toContain(DARWIN_PROCESS_OWNERSHIP_REMEDIATION);
  expect(remediation).toContain("REA_OBJDUMP_COMMAND");
  expect(launchFailures).toEqual({});
});

it("preserves Darwin process ownership inspection error with cleanup state without blaming rizin command", async () => {
  rejectOwnership(
    "prepare",
    new DarwinProcessOwnershipInspectionError(
      "Swift compiler failed to build process reader helper",
      { cleanupFailure: helperCleanupFailure },
    ),
  );
  const { error, projected, remediation, launchFailures } =
    await refusedLaunch("rizin");
  expect(projected).toMatchObject({
    code: "cleanup_incomplete",
    details: { provider_id: "process-ownership" },
  });
  expect(remediation).toContain(DARWIN_PROCESS_OWNERSHIP_REMEDIATION);
  expect(remediation).toContain("REA_RIZIN_COMMAND");
  expect(error.cleanupIncomplete).toBe(true);
  expect(error.cleanup).toEqual(helperCleanupFailure.cleanup);
  expect(launchFailures).toEqual({});
});

it.each([
  ["provider_timeout", undefined],
  ["cleanup_incomplete", helperCleanupFailure],
] as const)(
  "preserves the command deadline when macOS helper preparation aborts (%s)",
  async (code, cleanupFailure) => {
    const preparationFailure = new DarwinProcessOwnershipInspectionError(
      "Darwin process ownership helper preparation was cancelled",
      {
        cancellation: { reason: "timeout" },
        ...(cleanupFailure === undefined ? {} : { cleanupFailure }),
      },
    );
    const { error, projected, remediation, launchFailures } =
      await refusedLaunch(
        "objdump",
        rejectWith(
          new OwnedCommandFailure(
            "timeout",
            "Command deadline elapsed during ownership preparation.",
            null,
            null,
            { cause: preparationFailure, preparationFailure },
          ),
        ),
      );
    expect(primaryAnalysisError(error)).toBeInstanceOf(AnalysisTimeoutError);
    expect(projected.code).toBe(code);
    expect(error.cleanupIncomplete).toBe(cleanupFailure !== undefined);
    expect(error.cleanup).toEqual(cleanupFailure?.cleanup);
    expect(remediation).toContain("command_timeout_ms");
    expect(remediation).not.toContain("REA_OBJDUMP_COMMAND");
    expect(launchFailures).toEqual({});
  },
);

it("keeps caller cancellation primary when macOS helper preparation is cancelled with a spawn EMFILE reason", async () => {
  const reason = spawnFailure("EMFILE", "/usr/bin/swiftc");
  const { error, launchFailures } = await refusedLaunch(
    "objdump",
    rejectWith(
      new DarwinProcessOwnershipInspectionError(
        "Darwin process ownership helper preparation was cancelled",
        { cause: reason, cancellation: { reason } },
      ),
    ),
  );
  expect(error._tag).toBe("AnalysisCancelledError");
  expect(error.cause).toBe(reason);
  expect(launchFailures).toEqual({});
});

it.each([
  { code: "identity_snapshot_unavailable", tool: "objdump", darwin: true },
  { code: "baseline_unavailable", tool: "objdump", darwin: true },
  { code: "identity_snapshot_unavailable", tool: "objdump", darwin: false },
  { code: "baseline_unavailable", tool: "objdump", darwin: false },
  { code: "identity_snapshot_unavailable", tool: "rizin", darwin: false },
] as const)(
  "reports baseline admission failure $code for $tool with host recovery (darwin: $darwin)",
  async ({ code, tool, darwin }) => {
    if (darwin)
      vi.spyOn(systemProcessOwnershipHost, "platform", "get").mockReturnValue(
        "darwin",
      );
    const systemFailure =
      darwin && code === "baseline_unavailable" ? missingPs() : undefined;
    rejectOwnership(
      "captureBaseline",
      new ProcessAdmissionError(
        code,
        code === "identity_snapshot_unavailable"
          ? { live_processes: 2 }
          : undefined,
        systemFailure === undefined ? undefined : { cause: systemFailure },
      ),
    );
    const { projected, remediation, launchFailures } =
      await refusedLaunch(tool);
    expect(projected).toMatchObject(ownershipFailure({ admission_code: code }));
    const { diagnostics } = projected.details as { diagnostics: object };
    if (systemFailure === undefined)
      expect(diagnostics).not.toHaveProperty("system_code");
    else expect(diagnostics).toHaveProperty("system_code", "ENOENT");
    expect(projected.message).toContain(code);
    expect(remediation).toContain(
      processOwnershipAdmissionRecovery(
        code,
        darwin ? "darwin" : process.platform,
      ),
    );
    if (darwin) expect(remediation).not.toContain("/proc");
    expect(remediation).toContain(TOOLS[tool].setting);
    expect(launchFailures).toEqual({});
  },
);

it.each(["objdump", "rizin"] as const)(
  "records a real missing %s executable as a provider launch failure",
  async (tool) => {
    const { command, projected, remediation, launchFailures } =
      await refusedLaunch(tool);
    expect(projected).toMatchObject({
      code: "capability_unavailable",
      details: {
        provider_id: TOOLS[tool].providerId,
        diagnostics: {
          boundary: "provider-launch",
          command,
          system_code: "ENOENT",
        },
      },
    });
    expect(remediation).toContain(TOOLS[tool].setting);
    expect(launchFailures).toMatchObject(recordedLaunchFailure(tool, command));
  },
);

it.each([
  [
    "EIO",
    processOwnershipAdmissionRecovery("baseline_unavailable", "linux", "EIO"),
  ],
  [
    "EPERM",
    processOwnershipAdmissionRecovery("baseline_unavailable", "linux", "EPERM"),
  ],
  [
    undefined,
    processOwnershipAdmissionRecovery("baseline_unavailable", "linux"),
  ],
  ["ENOENT", LINUX_PROCESS_OWNERSHIP_REMEDIATION],
])(
  "gives ps failure %s its own Linux recovery and keeps the system code",
  async (code, recovery) => {
    vi.spyOn(processOutput, "execFileOutput").mockRejectedValue(
      Object.assign(new Error("ps failed"), code === undefined ? {} : { code }),
    );
    const failure = (await createSystemProcessOwnershipHost("linux", {})
      .captureBaseline?.()
      .catch((error: unknown) => error)) as LinuxOwnedProcessPrerequisiteError;
    expect(failure).toBeInstanceOf(LinuxOwnedProcessPrerequisiteError);
    expect(failure.remediationAction).toContain(recovery);
    if (code !== "ENOENT")
      expect(failure.remediationAction).not.toMatch(/procps|PATH/u);
    expect(failure.diagnostics).toMatchObject({
      boundary: "process-ownership",
    });
    if (code === undefined) {
      expect(failure.reason).toContain(
        "could not obtain the process table using ps: ps failed",
      );
      expect(failure.diagnostics).not.toHaveProperty("system_code");
    } else expect(failure.diagnostics).toHaveProperty("system_code", code);
  },
);

it("reports a Linux process table that omits this process", async () => {
  vi.spyOn(processOutput, "execFileOutput").mockResolvedValue({
    stdout: "    1     0     1     0 Ss   /sbin/init\n",
    stderr: "",
    stdoutBytes: 40,
    stderrBytes: 0,
  });
  const emptyTableHost = createSystemProcessOwnershipHost("linux", {});
  await expect(emptyTableHost.captureBaseline?.()).rejects.toMatchObject({
    diagnostics: {
      boundary: "process-ownership",
      admission_code: "current_process_unreported",
    },
  });
  const unreportedFailure = (await emptyTableHost
    .prepare?.()
    .catch((error: unknown) => error)) as LinuxOwnedProcessPrerequisiteError;
  expect(unreportedFailure).toBeInstanceOf(LinuxOwnedProcessPrerequisiteError);
  expect(unreportedFailure.remediationAction).toContain(
    processOwnershipAdmissionRecovery("current_process_unreported", "linux"),
  );
  expect(unreportedFailure.diagnostics).toMatchObject({
    boundary: "process-ownership",
    admission_code: "current_process_unreported",
  });
  expect(unreportedFailure.diagnostics).not.toHaveProperty("system_code");
});

it.each(["EIO", "EPERM"] as const)(
  "preserves system error code (%s) on Linux baseline capture without blaming procps/PATH or objdump command",
  async (code) => {
    rejectOwnership(
      "captureBaseline",
      new LinuxOwnedProcessPrerequisiteError(
        Object.assign(missingPs(), { code }),
        code,
      ),
    );
    const { projected, remediation, launchFailures } =
      await refusedLaunch("objdump");
    expect(projected).toMatchObject(ownershipFailure({ system_code: code }));
    expect(remediation).toContain(
      processOwnershipAdmissionRecovery("baseline_unavailable", "linux", code),
    );
    expect(remediation).not.toMatch(/procps|PATH|REA_OBJDUMP_COMMAND/u);
    expect(launchFailures).toEqual({});
  },
);

it("preserves target-read permission diagnostics before provider launch", async () => {
  let launches = 0;
  const path = resolve("read-denied-artifact");
  const service = launchService({
    stat: async () => {
      throw Object.assign(new Error("controlled target read denial"), {
        code: "EACCES",
      });
    },
    runOwned: async () => {
      launches += 1;
      return providerSnapshot();
    },
  });
  const result = await service.inspectWithObjdump({
    path,
    operation: "file_headers",
  });
  if (result.ok) throw new Error("Expected target admission failure");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "access_denied",
    details: { boundary: "filesystem-read", path, system_code: "EACCES" },
  });
  expect(launches).toBe(0);
});

it("retains successful architecture and artifact output for an admitted provider", async () => {
  const { path } = await ownedArtifact();
  const service = launchService({
    runOwned: async () => providerSnapshot(),
  });
  for (const input of [
    { operation: "architectures" },
    { path, operation: "file_headers" },
  ]) {
    const result = await service.inspectWithObjdump(input);
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      stdout: "captured owned output",
      completion_status: "complete",
    });
  }
});

const launchSequence = async (outcomes: readonly ("fails" | "runs")[]) => {
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  let calls = 0;
  const { command, service, run } = await configuredTool("objdump", {
    runOwned: async () => {
      const call = calls++;
      if (call === 0) {
        started.resolve();
        await release.promise;
      }
      if (outcomes[call] === "fails")
        throw new OwnedCommandFailure("process", "launch failed", null, null, {
          cause: Object.assign(new Error("missing executable"), {
            code: "ENOENT",
          }),
        });
      return providerSnapshot();
    },
  });
  return {
    run,
    started: started.promise,
    release: () => release.resolve(),
    expectState: (state: "clear" | "failed") => {
      const failures = service.observedLaunchFailures();
      if (state === "clear") expect(failures).toEqual({});
      else
        expect(failures).toMatchObject(
          recordedLaunchFailure("objdump", command),
        );
    },
  };
};

it("tracks observed launch failures and clears them after subsequent successful launch", async () => {
  const { run, release, expectState } = await launchSequence(["fails", "runs"]);
  release();
  expectState("clear");
  expect((await run()).ok).toBe(false);
  expectState("failed");
  expect((await run()).ok).toBe(true);
  expectState("clear");
});

it.each([
  { older: "runs", newer: "fails", newest: "runs" },
  { older: "fails", newer: "runs", newest: "fails" },
] as const)(
  "keeps the newer launch's state when an older launch that $older finishes after one that $newer",
  async ({ older, newer, newest }) => {
    const stateAfter = { fails: "failed", runs: "clear" } as const;
    const { run, started, release, expectState } = await launchSequence([
      older,
      newer,
      newest,
    ]);
    const first = run();
    try {
      await awaitAcknowledgement(started, first, "provider command");
      expect((await run()).ok).toBe(newer === "runs");
      expectState(stateAfter[newer]);
    } finally {
      release();
      await first.catch(() => undefined);
    }
    expect((await first).ok).toBe(older === "runs");
    expectState(stateAfter[newer]);
    expect((await run()).ok).toBe(newest === "runs");
    expectState(stateAfter[newest]);
  },
);

it("keeps Windows native runner load and self-test failures out of command-launch state", async () => {
  const { projected, remediation, launchFailures } = await refusedLaunch(
    "objdump",
    rejectWith(
      new WindowsNativeAuthorityUnavailableError({
        available: false,
        failureStage: "self-test",
        retryable: true,
        reason:
          "REA Windows native self-test failed: Job Object assignment denied",
      }),
    ),
  );
  expect(projected).toMatchObject({
    retryable: true,
    ...ownershipFailure({
      control_code: "windows-native-authority-unavailable",
      failure_stage: "self-test",
    }),
  });
  expect(projected.details).toMatchObject({
    operation: "prepare_owned_process",
  });
  expect(remediation).toContain("REA_OBJDUMP_COMMAND");
  expect(remediation).not.toContain("Set REA_OBJDUMP_COMMAND");
  expect(launchFailures).toEqual({});
});

const fakeWindowsAuthority = (
  throwOnSpawn: () => Error,
): WindowsNativeAuthority => ({
  imagePath: "C:\\Temp\\rea-native-fixture\\rea-windows-x64.node",
  imageIdentity: {
    volumeSerial: "0000000000000001",
    fileId: "00000000000000000000000000000001",
  },
  inspection: {
    abiVersion: 1,
    nodeApiVersion: 8,
    architecture: "x64",
    filesystem: {
      requestedPath: "C:\\probe",
      finalPath: "C:\\probe",
      filesystem: "NTFS",
      volumeSerial: "0".repeat(16),
      fileId: "0".repeat(32),
      size: 0,
      directory: true,
    },
    privateDacl: true,
    privateBridgeDescriptorAccess: true,
    atomicJobAssignment: true,
    killOnOwnerClose: true,
    protocolStdin: true,
    jobMemoryLimit: true,
  },
  call: (operation) => {
    if (operation === "process_spawn") throw throwOnSpawn();
    throw new Error(`Unmodeled native operation ${operation}`);
  },
});

const win32Failure = (
  command: string,
  constraint: string,
  code: string,
  win32Code: number,
): Error =>
  Object.assign(
    new Error(`${constraint} [${command}] (Win32 ${String(win32Code)})`),
    { code, constraint, requestedPath: command, win32Code },
  );

it("keeps Windows process_spawn host-control rejections out of command-launch state while recording CreateProcessW executable failures", async () => {
  const { path } = await ownedArtifact();
  const commands = {
    objdump: "C:\\tools\\llvm-objdump.exe",
    rizin: "C:\\tools\\rizin.exe",
  };
  let failure = new Error("unset");
  const authority = fakeWindowsAuthority(() => failure);
  const service = launchService({
    environment: {
      REA_OBJDUMP_COMMAND: commands.objdump,
      REA_RIZIN_COMMAND: commands.rizin,
    },
    runOwned: async (spawn) => {
      new WindowsOwnedProcess(
        spawn.command,
        spawn.arguments,
        spawn.cwd,
        spawn.env ?? {},
        spawn.windowsVerbatimArguments ?? false,
        { authority },
      );
      return providerSnapshot();
    },
  });
  const run = async (tool: Tool) =>
    refusalOf(
      tool === "objdump"
        ? await service.inspectWithObjdump({ path, operation: "file_headers" })
        : await service.executeRizinCommand({ path, command: "iI" }),
    );
  for (const [tool, constraint, code, win32Code] of [
    [
      "objdump",
      "Caller CPU affinity cannot bound an owned process in another processor group",
      "ERR_REA_WINDOWS_NATIVE",
      87,
    ],
    [
      "rizin",
      "Suspended process has no owned Job Object membership",
      "EACCES",
      5,
    ],
  ] as const) {
    failure = win32Failure(commands[tool], constraint, code, win32Code);
    const { projected, remediation } = await run(tool);
    expect(projected).toMatchObject({
      retryable: true,
      ...ownershipFailure({
        control_code: "windows-native-spawn-control-unavailable",
        constraint,
      }),
    });
    expect(projected.details).toMatchObject({
      operation: "prepare_owned_process",
    });
    expect(remediation).toContain(TOOLS[tool].setting);
    expect(remediation).not.toContain(`Set ${TOOLS[tool].setting}`);
  }
  expect(service.observedLaunchFailures()).toEqual({});
  failure = win32Failure(
    commands.objdump,
    "Create process atomically inside owned Job Object failed",
    "ENOENT",
    2,
  );
  expect((await run("objdump")).projected).toMatchObject({
    code: "capability_unavailable",
    details: {
      provider_id: "objdump.command",
      operation: "inspect_with_objdump",
      diagnostics: {
        boundary: "provider-launch",
        command: commands.objdump,
        system_code: "ENOENT",
      },
    },
  });
  expect(service.observedLaunchFailures()).toEqual(
    recordedLaunchFailure("objdump", JSON.stringify(commands.objdump)),
  );
});
