import { expect, it, onTestFinished, vi } from "vitest";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  expectResultError,
  expectResultValue,
} from "../../../tests/support/expectResultValue.js";
import { request } from "../../domain/desktop/appBuild.fixture.js";
import { PrivateRuntimeRoot } from "../../process/PrivateRuntimeRoot.js";
import {
  AgentEnvComputer,
  ComputerStartFailure,
} from "../../desktop/AgentEnvComputer.js";
import { ComputerHelper } from "../../desktop/AgentEnvComputerHelper.js";
import { ScreenJudgeProcess } from "../../desktop/ScreenJudgeProcess.js";
import { BuildComputerLongRuns } from "../../desktop/BuildComputerLongRuns.js";
import { DesktopBuildComputers } from "./DesktopBuildComputers.js";
import { DesktopBuildCapture } from "./DesktopBuildCapture.js";
import { DesktopRemoteTaskReaders } from "./DesktopRemoteTaskReaders.js";
import { readHostFile } from "../../desktop/HostFileRead.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";

const VERIFIED = { verified: true, teardown: "agentenv" } as const;

const refused = (reason: string, resource: string) => ({
  verified: false as const,
  reason,
  resources: [resource],
});

const restoredAfterTest = <Spy extends { mockRestore(): void }>(
  spy: Spy,
): Spy => {
  onTestFinished(() => spy.mockRestore());
  return spy;
};

const buildComputers = (environment: Readonly<Record<string, string>> = {}) => {
  const computers = new DesktopBuildComputers(
    {
      REA_AGENT_ENV_COMMAND: "/runner",
      REA_DOCKER_COMMAND: "/docker",
      ...environment,
    },
    readHostFile,
  );
  onTestFinished(() => computers.closeAll().catch(() => computers.closeAll()));
  return computers;
};

const startBundle = (computers: DesktopBuildComputers, path = "/bundle") =>
  computers.start(
    { source: { kind: "bundle", path } },
    new AbortController().signal,
  );

const failStart = (cause: Error, release: () => Promise<unknown>) => {
  restoredAfterTest(vi.spyOn(ComputerHelper, "spawn")).mockResolvedValue({
    release,
    output: () => undefined,
  } as never);
  restoredAfterTest(vi.spyOn(AgentEnvComputer, "connect")).mockRejectedValue(
    cause,
  );
};

const runningComputer = async (computer: object) => {
  restoredAfterTest(vi.spyOn(ComputerHelper, "spawn")).mockResolvedValue(
    {} as never,
  );
  restoredAfterTest(vi.spyOn(AgentEnvComputer, "connect")).mockResolvedValue({
    computer: { sandboxId: "sandbox", ...computer },
    frame: { structured: null, content: [] },
  } as never);
  const computers = buildComputers();
  const started = expectResultValue(await startBundle(computers));
  return { computers, id: started.value.computer_id };
};

it("resolves the original failed start's cleanup after its retained computer closes", async () => {
  failStart(
    new Error("readiness failed"),
    vi
      .fn()
      .mockResolvedValueOnce(refused("container busy", "sandbox"))
      .mockResolvedValue(VERIFIED),
  );
  const computers = buildComputers();
  const error = expectResultError(await startBundle(computers));
  const id = error.diagnostics?.computer_id;
  if (typeof id !== "string") throw new Error("Expected retained computer id");
  expect(error.cleanupIncomplete).toBe(true);
  expect(error.cleanupResources).toEqual(["sandbox"]);
  expect((await computers.close(id)).ok).toBe(true);
  expect(error.cleanupIncomplete).toBe(false);
  expect(error.cleanupResources).toEqual([]);
  expect(error.userMessage).toBe("readiness failed");
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "preserves a readiness failure while reporting that seed locks could not be checked",
  async () => {
    const bundle = await createTestTempDirectory("rea-unreadable-build-seed-");
    const envs = join(bundle, "envs");
    await mkdir(envs);
    await chmod(envs, 0);
    onTestFinished(() => chmod(envs, 0o700));
    const original = new ComputerStartFailure(
      "Application readiness failed",
      "Repair the app",
      { reason: "not_ready" },
    );
    failStart(original, async () => VERIFIED);
    const error = expectResultError(
      await startBundle(buildComputers(), bundle),
    );
    expect(error.userMessage).toContain(original.message);
    expect(error.userMessage).toContain("could not check");
    expect(error.cause).toMatchObject({ reason: "not_ready", cause: original });
  },
);

it("retains a failed bundle workspace and its write error until shutdown retries cleanup", async () => {
  const folder = await createTestTempDirectory("rea-build-bundle-cleanup-");
  const payload = join(folder, "payload.tar");
  await writeFile(payload, "controlled payload");
  const create = PrivateRuntimeRoot.create.bind(PrivateRuntimeRoot);
  let workspace: PrivateRuntimeRoot | undefined;
  onTestFinished(() => workspace?.close());
  restoredAfterTest(vi.spyOn(PrivateRuntimeRoot, "create")).mockImplementation(
    async (options) => {
      workspace = await create(options);
      await writeFile(join(workspace.path, "bundle"), "blocks bundle creation");
      vi.spyOn(workspace, "close").mockRejectedValueOnce(
        new Error("workspace removal failed"),
      );
      return workspace;
    },
  );
  const computers = buildComputers({ REA_BUILD_COMPUTER_REA_ARCHIVE: payload });
  const error = expectResultError(
    await computers.start(
      {
        source: request({
          kind: "archive",
          package: "mousepad",
          extra_packages: [],
        }),
      },
      new AbortController().signal,
    ),
  );
  if (workspace === undefined) throw new Error("Expected a bundle workspace");
  expect(error.userMessage).toContain("ENOTDIR");
  expect(error.cleanup?.reason).toContain("workspace removal failed");
  expect(error.cleanupResources).toEqual([workspace.path]);
  await expect(access(workspace.path)).resolves.toBeUndefined();
  await computers.closeAll();
  await expect(access(workspace.path)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(error.cleanupIncomplete).toBe(false);
});

it("releases the computer even if judge cleanup fails", async () => {
  const close = vi.fn().mockResolvedValue(VERIFIED);
  const judge = restoredAfterTest(
    vi.spyOn(ScreenJudgeProcess.prototype, "close"),
  )
    .mockResolvedValueOnce(refused("judge failed", "judge"))
    .mockResolvedValue(VERIFIED);
  const { computers, id } = await runningComputer({ close });
  const error = expectResultError(await computers.close(id));
  expect(error.cleanupResources).toEqual(expect.arrayContaining(["judge"]));
  expect(close).toHaveBeenCalledTimes(1);
  expect((await computers.close(id)).ok).toBe(true);
  expect(error.cleanupIncomplete).toBe(false);
  expect(error.cleanupResources).toEqual([]);
  expect(close).toHaveBeenCalledTimes(1);
  expect(judge).toHaveBeenCalledTimes(2);
});

it("retries only the owner that still fails when judge and computer cleanup both fail", async () => {
  const close = vi
    .fn()
    .mockResolvedValueOnce(refused("computer failed", "sandbox"))
    .mockResolvedValue(VERIFIED);
  const judge = restoredAfterTest(
    vi.spyOn(ScreenJudgeProcess.prototype, "close"),
  )
    .mockResolvedValueOnce(refused("judge failed", "judge"))
    .mockResolvedValueOnce(refused("judge still failed", "judge"))
    .mockResolvedValue(VERIFIED);
  const { computers, id } = await runningComputer({ close });
  const error = expectResultError(await computers.close(id));
  expect(error.cleanupResources).toEqual(
    expect.arrayContaining(["judge", "sandbox"]),
  );
  expect(close).toHaveBeenCalledTimes(1);
  expect((await computers.close(id)).ok).toBe(false);
  expect(error.cleanupResources).toEqual(["judge"]);
  expect(error.cleanupIncomplete).toBe(true);
  expect((await computers.close(id)).ok).toBe(true);
  expect(error.cleanupIncomplete).toBe(false);
  expect(error.cleanupResources).toEqual([]);
  expect(close).toHaveBeenCalledTimes(2);
  expect(judge).toHaveBeenCalledTimes(3);
});

it("tears the computer down when a long run is unsettled, and resolves that run only after teardown", async () => {
  const close = vi
    .fn()
    .mockResolvedValueOnce(refused("container busy", "sandbox"))
    .mockResolvedValue(VERIFIED);
  const resolve = restoredAfterTest(
    vi.spyOn(
      BuildComputerLongRuns.prototype,
      "resolveAfterVerifiedComputerTeardown",
    ),
  );
  restoredAfterTest(
    vi.spyOn(BuildComputerLongRuns.prototype, "release"),
  ).mockResolvedValue(refused("command output is incomplete", "job"));
  const { computers, id } = await runningComputer({ close });
  const error = expectResultError(await computers.close(id));
  expect(close).toHaveBeenCalledTimes(1);
  expect(resolve).not.toHaveBeenCalled();
  expect(error.cleanupResources).toEqual(
    expect.arrayContaining(["job", "sandbox"]),
  );
  expect(error.diagnostics?.reason).toContain("command output is incomplete");
  expect(error.diagnostics?.reason).toContain("container busy");
  expect((await computers.close(id)).ok).toBe(true);
  expect(close).toHaveBeenCalledTimes(2);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(error.cleanupIncomplete).toBe(false);
});

it("retains the computer while command and reader cleanup fail, but still releases the judge", async () => {
  const close = vi.fn().mockResolvedValue(VERIFIED);
  restoredAfterTest(vi.spyOn(BuildComputerLongRuns.prototype, "release"))
    .mockResolvedValueOnce(refused("command failed", "job"))
    .mockResolvedValue(VERIFIED);
  restoredAfterTest(vi.spyOn(DesktopRemoteTaskReaders.prototype, "release"))
    .mockResolvedValueOnce(refused("reader failed", "reader"))
    .mockResolvedValue(VERIFIED);
  const judge = restoredAfterTest(
    vi.spyOn(ScreenJudgeProcess.prototype, "close"),
  )
    .mockResolvedValueOnce(refused("judge failed", "judge"))
    .mockResolvedValue(VERIFIED);
  const { computers, id } = await runningComputer({ close });
  const error = expectResultError(await computers.close(id));
  expect(error.cleanupResources).toEqual(
    expect.arrayContaining(["job", "reader", "judge"]),
  );
  expect(close).not.toHaveBeenCalled();
  expect(judge).toHaveBeenCalledTimes(1);
  expect((await computers.close(id)).ok).toBe(true);
  expect(error.cleanupIncomplete).toBe(false);
  expect(close).toHaveBeenCalledTimes(1);
});

it("tears the computer down when a remote task reader is terminally uncertain, and resolves that reader after teardown", async () => {
  const close = vi.fn().mockResolvedValue(VERIFIED);
  const { computers, id } = await runningComputer({
    close,
    exec: vi.fn().mockResolvedValue({
      exit_code: null,
      timed_out: true,
      stdout: "",
      stderr: "",
    }),
  });
  const steps = computers.steps(id);
  if (steps === undefined) throw new Error("Expected live computer steps");
  await expect(
    steps.witness.readers.read(
      [
        {
          id: "note",
          file: "Documents/note",
          argv: ["reader", "{file}"],
          output: "json",
        },
      ],
      new AbortController().signal,
    ),
  ).rejects.toThrow(ProviderCleanupError);
  expect((await computers.close(id)).ok).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
});

it("DesktopBuildCapture.start runs stop rollback with an un-aborted signal when cancelled during launch", async () => {
  const controller = new AbortController();
  let stopSignalAborted: boolean | undefined;
  const schemaBytes = Buffer.from(
    JSON.stringify({
      options: {
        properties: { syntheticSeed: {}, taskEnd: {} },
      },
    }),
  );
  const capture = new DesktopBuildCapture(
    {
      exec: async (
        argv: readonly string[],
        _timeoutS: number,
        signal?: AbortSignal,
      ) => {
        const command = argv[4];
        if (command === "run") {
          return {
            exit_code: 0,
            timed_out: false,
            stdout: JSON.stringify({
              exit_code: 0,
              stdout_bytes: schemaBytes.length,
              stderr: "",
            }),
            stderr: "",
          };
        }
        if (command === "start") {
          controller.abort("caller cancelled start");
          throw controller.signal.reason;
        }
        if (command === "stop") {
          stopSignalAborted = signal?.aborted ?? false;
          return {
            exit_code: 0,
            timed_out: false,
            stdout: JSON.stringify({ absent: true }),
            stderr: "",
          };
        }
        return {
          exit_code: 0,
          timed_out: false,
          stdout: JSON.stringify({ ok: true }),
          stderr: "",
        };
      },
      homeFiles: async (paths: readonly string[]) =>
        new Map(paths.map((p) => [p, schemaBytes])),
      redacted: (text: string) => text,
      callTool: async () => ({ isError: false, structured: null, content: [] }),
      addHomeFiles: async () => undefined,
    } as never,
    request({ kind: "archive", package: "mousepad", extra_packages: [] }),
  );
  const captureStarted = await capture.start({}, controller.signal);
  expect(captureStarted.ok).toBe(false);
  expect(stopSignalAborted).toBe(false);
  if (!captureStarted.ok)
    expect(captureStarted.error._tag).toBe("AnalysisCancelledError");
});
