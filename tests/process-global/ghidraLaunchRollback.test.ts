import { createTestArtifactResourceScope } from "../fixtures/artifactResourceScope.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({
  failure: new Error("controlled manifest failure"),
  failManifest: true,
  beforeManifestError: undefined as undefined | (() => Promise<void>),
}));
vi.mock("write-file-atomic", async (importOriginal) => {
  const actual = await importOriginal<{
    default: typeof import("write-file-atomic");
  }>();
  return {
    default: async (...args: Parameters<typeof actual.default>) => {
      if (
        fault.failManifest &&
        typeof args[0] === "string" &&
        args[0].endsWith("/ownership.json")
      ) {
        await fault.beforeManifestError?.();
        throw fault.failure;
      }
      return actual.default(...args);
    },
  };
});

import {
  GhidraHeadlessLauncher,
  GhidraLaunchError,
  type GhidraLauncher,
  type GhidraLaunchSession,
} from "../../src/ghidra/GhidraLauncher.js";
import { bindGhidraSessionFailure } from "../../src/ghidra/GhidraSessionError.js";
import { AnalysisCancelledError } from "../../src/domain/analysisErrorCore.js";
import { GhidraClient } from "../../src/ghidra/GhidraClient.js";
import {
  spawnOwnedProviderProcess,
  type SpawnedOwnedProviderProcess,
} from "../../src/process/ProviderProcess.js";
import {
  cleanupOwnedProcessGroup,
  type ProcessCleanupFailure,
} from "../../src/process/ProcessOwnership.js";
import { expectResultError } from "../support/expectResultValue.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { phaseArrival, phaseGate } from "../support/lifecycleHarness.js";
import { ghidraFixturePath } from "../boundary/providers/ghidra/ghidraClient.fixture.js";

const owners: SpawnedOwnedProviderProcess[] = [];
const clients: GhidraClient[] = [];
let denyCleanup = true;
beforeEach(() => {
  denyCleanup = true;
  fault.failManifest = true;
  fault.beforeManifestError = undefined;
});
afterEach(async () => {
  denyCleanup = false;
  for (const client of clients.splice(0)) await client.close();
  for (const owner of owners.splice(0))
    expect(await cleanupOwnedProcessGroup(owner.ownership)).toMatchObject({
      cleaned: true,
    });
});

const incomplete: ProcessCleanupFailure = {
  cleaned: false,
  reason: "mixed fixture outcomes",
  failures: [
    {
      pid: 123,
      reason: "process-identity-unavailable",
      diagnostic: "controlled identity uncertainty",
    },
  ],
  unverified: [{ pid: 456, diagnostic: "controlled observation unavailable" }],
};
type LauncherOptions = ConstructorParameters<typeof GhidraHeadlessLauncher>[0];

const launcherIn = (
  root: string,
  overrides: Pick<LauncherOptions, "javaLaunch" | "spawnProcess">,
) =>
  new GhidraHeadlessLauncher({
    configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
    environment: {},
    platform: process.platform,
    analyzeHeadlessPath: join(root, "support", "analyzeHeadless"),
    javaHome: join(root, "jdk"),
    bridgeScriptPath: join(root, "ReaGhidraBridge.java"),
    ...overrides,
  });

const fixture = async (
  rollback: () => Promise<ProcessCleanupFailure>,
  afterSpawn?: () => void,
) => {
  const root = await createTestTempDirectory("rea-launch-rollback-");
  const launcher = launcherIn(root, {
    javaLaunch: async () => ({
      command: process.execPath,
      arguments: ["-e", "setInterval(()=>{},1000)"],
      environment: {},
    }),
    spawnProcess: async (options) => {
      const spawned = await spawnOwnedProviderProcess(options);
      owners.push(spawned);
      afterSpawn?.();
      return {
        ...spawned,
        cleanup: () =>
          denyCleanup
            ? rollback()
            : cleanupOwnedProcessGroup(spawned.ownership),
      };
    },
  });
  const session: GhidraLaunchSession = {
    runtimeRoot: root,
    transport: "unix-socket",
    endpointPath: join(root, "bridge.sock"),
    token: "fixture-token",
    runId: randomUUID(),
    targetPath: join(root, "unused-target"),
    targetSha256: "a".repeat(64),
    providerVersion: "test",
    profileDigest: "b".repeat(64),
  };
  const launch = async (signal?: AbortSignal) => {
    const result = await launcher.launch(session, {
      resourceScope: createTestArtifactResourceScope(),
      ...(signal === undefined ? {} : { signal }),
    });
    return expectLaunchError(result);
  };
  return { launcher, session, launch };
};

const expectLaunchError = (
  result: Awaited<ReturnType<GhidraHeadlessLauncher["launch"]>> | undefined,
): GhidraLaunchError => {
  if (
    result === undefined ||
    result.ok ||
    !(result.error instanceof GhidraLaunchError)
  )
    throw new Error("Expected launch failure");
  return result.error;
};

const releaseRetained = async (error: GhidraLaunchError) => {
  denyCleanup = false;
  expect(await error.partialLaunch?.cleanup?.()).toMatchObject({
    cleaned: true,
  });
};

const clientFor = async (
  launcher: GhidraLauncher,
  options: { readonly diagnosticsDir?: string } = {},
) => {
  const observed: {
    session?: GhidraLaunchSession;
    launched?: Awaited<ReturnType<GhidraLauncher["launch"]>>;
  } = {};
  const client = new GhidraClient({
    launcher: {
      launch: async (session, launchOptions) => {
        observed.session = session;
        observed.launched = await launcher.launch(session, launchOptions);
        return observed.launched;
      },
    },
    targetPath: ghidraFixturePath,
    targetSha256: createHash("sha256")
      .update(await readFile(ghidraFixturePath))
      .digest("hex"),
    providerVersion: "test",
    profileDigest: "b".repeat(64),
    startupTimeoutMs: 5000,
    ...options,
  });
  clients.push(client);
  return { client, observed };
};

const exportingClient = async (
  script: readonly string[],
  afterSpawn: (
    spawned: SpawnedOwnedProviderProcess,
    readyPath: string,
    signal: AbortSignal | undefined,
  ) => Promise<void> | void,
) => {
  const root = await createTestTempDirectory("rea-launch-rollback-");
  const readyPath = join(root, "child-ready");
  let token = "";
  const launcher = launcherIn(root, {
    javaLaunch: async () => ({
      command: process.execPath,
      arguments: [
        "-e",
        [
          "const fs = require('node:fs');",
          "fs.writeSync(1, 'startup:' + process.env.TEST_TOKEN + '\\n');",
          "fs.writeSync(2, 'startup-err:' + process.env.TEST_TOKEN + '\\n');",
          ...script,
        ].join(" "),
      ],
      environment: { TEST_TOKEN: token, READY_FILE: readyPath },
    }),
    spawnProcess: async (options) => {
      const spawned = await spawnOwnedProviderProcess(options);
      owners.push(spawned);
      await afterSpawn(spawned, readyPath, options.signal);
      return spawned;
    },
  });
  const { client, observed } = await clientFor(
    {
      launch: (session, options) => {
        token = session.token;
        return launcher.launch(session, options);
      },
    },
    {
      diagnosticsDir: await createTestTempDirectory(
        "rea-launch-rollback-diagnostics-",
      ),
    },
  );
  const expectExported = async (
    result: Awaited<ReturnType<GhidraClient["start"]>>,
    kind: "start" | "cancelled",
  ) => {
    const error = expectResultError(result);
    expect(error.kind).toBe(kind);
    expect(error.cleanupFailure).toBeUndefined();
    const launchError = expectLaunchError(observed.launched);
    expect(launchError.partialLaunch).toBeUndefined();
    expect(launchError.outputComplete).toBe(true);
    const exportPath = error.diagnostics.diagnostics_export_path;
    if (typeof exportPath !== "string" || observed.session === undefined)
      throw new Error("Expected diagnostic export path and runtime root");
    for (const [stream, prefix] of [
      ["stdout", "startup"],
      ["stderr", "startup-err"],
    ] as const) {
      const text = await readFile(join(exportPath, `${stream}.log`), "utf8");
      expect(text).toContain(`${prefix}:[REDACTED]`);
      expect(text).not.toContain(token);
    }
    expect(
      JSON.parse(await readFile(join(exportPath, "manifest.json"), "utf8")),
    ).toMatchObject({
      files: {
        stdout: { status: "complete" },
        stderr: { status: "complete" },
      },
    });
    await expect(access(observed.session.runtimeRoot)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await client.close()).ok).toBe(true);
  };
  return { client, expectExported };
};

it.skipIf(process.platform === "win32").each([
  { completion: "undefined rejection", rejection: undefined, cancel: false },
  {
    completion: "error rejection",
    rejection: new Error("rollback rejected"),
    cancel: false,
  },
  {
    completion: "synchronous throw during cancellation",
    rejection: undefined,
    cancel: true,
  },
])(
  "retains the process and primary failure after $completion",
  async ({ rejection, cancel }) => {
    const controller = new AbortController();
    const { launch } = await fixture(() => {
      if (cancel) {
        controller.abort(null);
        throw rejection;
      }
      return Promise.reject(rejection);
    });
    const error = await launch(controller.signal);
    expect(controller.signal.aborted).toBe(cancel);
    expect(error.rollbackFailure).toEqual({
      kind: "rejected",
      cause: rejection,
    });
    const aggregate = error.cause;
    if (
      !(aggregate instanceof AggregateError) ||
      !(aggregate.cause instanceof GhidraLaunchError)
    )
      throw new Error("Expected launch and rollback failures");
    expect(aggregate.errors).toEqual([aggregate.cause, rejection]);
    expect(aggregate.cause.cause).toBe(fault.failure);
    expect(owners[0]?.process.exitCode).toBeNull();
    await releaseRetained(error);
  },
);

it.skipIf(process.platform === "win32")(
  "retains structured mixed-member rollback evidence through session projection",
  async () => {
    const { launch } = await fixture(async () => incomplete);
    const error = await launch();
    expect(error.partialLaunch).toBeDefined();
    expect(error).toMatchObject({
      rollbackFailure: { kind: "incomplete", result: incomplete },
    });
    const projected = bindGhidraSessionFailure(() => ({}))(
      "start",
      error.message,
      error,
    );
    expect(projected.diagnostics).toMatchObject({
      failure_cause: {
        rollback_failure: { kind: "incomplete", result: incomplete },
      },
    });
    await releaseRetained(error);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["rejection", "late cancellation"] as const)(
  "client retains the failed runtime until retry after rollback %s",
  async (scenario) => {
    const controller = new AbortController();
    const { launcher } = await fixture(async () => {
      if (scenario === "rejection") throw undefined;
      controller.abort(null);
      return incomplete;
    });
    const { client, observed } = await clientFor(launcher);
    const error = expectResultError(await client.start(controller.signal));
    expect(controller.signal.aborted).toBe(scenario === "late cancellation");
    expect(error).toMatchObject({
      kind: "start",
      cleanupFailure: { cleanupIncomplete: true },
    });
    const failure = error.cause;
    const aggregate =
      failure instanceof GhidraLaunchError ? failure.cause : undefined;
    if (
      !(aggregate instanceof AggregateError) ||
      !(aggregate.cause instanceof GhidraLaunchError)
    )
      throw new Error("Expected the original launch failure");
    expect(aggregate.cause.cause).toBe(fault.failure);
    expect(error.diagnostics).toMatchObject({
      failure_cause: {
        cause: { cause: { cause: { message: fault.failure.message } } },
      },
    });
    const owned = owners[0]?.process;
    const runtimeRoot = observed.session?.runtimeRoot;
    if (owned === undefined || runtimeRoot === undefined)
      throw new Error("Expected an admitted process and runtime root");
    expect(owned.exitCode).toBeNull();
    expect(owned.signalCode).toBeNull();
    await expect(access(runtimeRoot)).resolves.toBeUndefined();
    denyCleanup = false;
    expect(await client.close()).toMatchObject({ ok: true });
    expect(owned.exitCode !== null || owned.signalCode !== null).toBe(true);
    expect(error.cleanupFailure?.cleanupIncomplete).toBe(false);
    await expect(access(runtimeRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("bounds and redacts rollback evidence with explicit truncation", () => {
  const value = "sensitive-transport-token";
  const result: ProcessCleanupFailure = {
    cleaned: false,
    reason: value + "x".repeat(4096),
    failures: [
      {
        pid: 1,
        reason: "run-token-mismatch",
        diagnostic: value + "y".repeat(4096),
      },
    ],
    unverified: [{ pid: 2, diagnostic: value + "z".repeat(4096) }],
  };
  const launch = new GhidraLaunchError("primary", {
    rollbackFailure: { kind: "incomplete", result },
  });
  const projected = bindGhidraSessionFailure(
    () => ({}),
    (text) => text.replaceAll(value, "[REDACTED]"),
  )("start", "primary", launch);
  expect(JSON.stringify(projected.diagnostics)).not.toContain(value);
  expect(projected.diagnostics).toMatchObject({
    failure_cause: {
      rollback_failure: {
        result: {
          reason_truncated: true,
          failures: [{ diagnostic_truncated: true }],
          unverified: [{ diagnostic_truncated: true }],
        },
      },
    },
  });
});

it("bounds aggregate member evidence and retains complete producer facts", () => {
  const rows = Array.from({ length: 500 }, (_, pid) => ({
    pid,
    diagnostic: "\u0001".repeat(2000),
  }));
  const result: ProcessCleanupFailure = {
    cleaned: false,
    reason: "many controlled members",
    failures: rows.map((row) => ({
      ...row,
      reason: "process-identity-unavailable" as const,
    })),
    unverified: rows,
  };
  const launch = new GhidraLaunchError("primary", {
    rollbackFailure: { kind: "incomplete", result },
  });
  const projected = bindGhidraSessionFailure(() => ({}))(
    "start",
    "primary",
    launch,
  );
  const cause = projected.diagnostics["failure_cause"] as {
    rollback_failure: {
      result: {
        failures: unknown[];
        unverified: unknown[];
        failures_omitted?: number;
        unverified_omitted?: number;
      };
    };
  };
  const output = cause.rollback_failure.result;
  expect(output.failures.length + (output.failures_omitted ?? 0)).toBe(500);
  expect(output.unverified.length + (output.unverified_omitted ?? 0)).toBe(500);
  expect(Buffer.byteLength(JSON.stringify(projected.diagnostics))).toBeLessThan(
    10 * 1024,
  );
  expect(launch.rollbackFailure).toEqual({ kind: "incomplete", result });
});

it.skipIf(process.platform === "win32").each([null, "stop after spawn"])(
  "retains producer cancellation and exact process cleanup through failed rollback %j",
  async (reason) => {
    fault.failManifest = false;
    const controller = new AbortController();
    const { launch } = await fixture(
      async () => incomplete,
      () => controller.abort(reason),
    );
    const error = await launch(controller.signal);
    expect(error.primaryFailure).toBeInstanceOf(AnalysisCancelledError);
    expect(error.primaryFailure?.cause).toBe(reason);
    expect(error.rollbackFailure).toEqual({
      kind: "incomplete",
      result: incomplete,
    });
    expect(error.partialLaunch).toBeDefined();
    await releaseRetained(error);
  },
);

it.skipIf(process.platform === "win32")(
  "client preserves an earlier manifest failure when the final caller cancels during rollback",
  async () => {
    const controller = new AbortController();
    const { launcher } = await fixture(async () => {
      controller.abort(null);
      return incomplete;
    });
    const { client } = await clientFor(launcher);
    const error = expectResultError(await client.start(controller.signal));
    expect(error).toMatchObject({
      kind: "start",
      cleanupFailure: { cleanupIncomplete: true },
    });
    expect(JSON.stringify(error.diagnostics)).toContain(fault.failure.message);
    denyCleanup = false;
    expect(await client.close()).toMatchObject({ ok: true });
    expect(error.cleanupFailure?.cleanupIncomplete).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps the log coordinates of a started launch whose rollback succeeded",
  async () => {
    denyCleanup = false;
    const { launch, session } = await fixture(async () => incomplete);
    const error = await launch();
    expect(error.partialLaunch).toBeUndefined();
    expect(error.logPaths).toEqual({
      ghidraLogPath: join(session.runtimeRoot, "ghidra.log"),
      scriptLogPath: join(session.runtimeRoot, "script.log"),
    });
  },
);

it.skipIf(process.platform === "win32").each([
  { scenario: "ownership write failure", failOwnership: true },
  { scenario: "post-spawn cancellation", failOwnership: false },
])(
  "exports stdout and stderr when POSIX rollback completes after $scenario",
  async ({ failOwnership }) => {
    denyCleanup = false;
    fault.failManifest = failOwnership;
    const controller = new AbortController();
    const { client, expectExported } = await exportingClient(
      [
        "fs.writeFileSync(process.env.READY_FILE, 'ready');",
        "setInterval(() => {}, 1000);",
      ],
      async (spawned, readyPath, signal) => {
        await expect
          .poll(() => ({
            ready: existsSync(readyPath),
            exitCode: spawned.process.exitCode,
          }))
          .toEqual({ ready: true, exitCode: null });
        if (failOwnership) return;
        controller.abort("stop after spawn");
        await expect.poll(() => signal?.aborted ?? true).toBe(true);
      },
    );
    await expectExported(
      await client.start(controller.signal),
      failOwnership ? "start" : "cancelled",
    );
  },
);

it.skipIf(process.platform === "win32")(
  "exports stdout and stderr from a fast-exiting POSIX child before ownership write fails",
  async () => {
    denyCleanup = false;
    const manifestGate = phaseGate<void, void>();
    const childClosed = phaseArrival<void>();
    fault.beforeManifestError = () => manifestGate.hold();
    const { client, expectExported } = await exportingClient(
      ["process.exit(1);"],
      (spawned) => {
        spawned.process.once("close", () => childClosed.arrive());
      },
    );
    const started = client.start();
    try {
      await manifestGate.reached(started, "ownership.json write fault");
      await childClosed.reached(started, "fast-exiting child close");
    } finally {
      manifestGate.release();
      await started.catch(() => undefined);
    }
    await expectExported(await started, "start");
  },
);
