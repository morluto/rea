import { answeringLimiterProbes } from "../../support/evm/answeringLimiterProbes.js";
import { EVMOLE_VERSION } from "../../../src/evm/EvmoleProviderIdentity.js";
import { emptyEvmoleReplyJson } from "../../fixtures/evm/interface.js";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  processHasStopped,
  expectProcessRunning,
} from "../../support/process/observePosixProcess.js";

const LIMITS_PATH = "/proc/self/limits";
const limitReport = [
  "Max address space         unlimited            unlimited            bytes",
  "Max cpu time              unlimited            unlimited            seconds",
  "Max file size             unlimited            unlimited            bytes",
].join("\n");

const closeState = vi.hoisted(() => ({
  path: "",
  kernelReport: "",
  failures: 0,
  onClosed: undefined as (() => void) | undefined,
  onClosing: undefined as (() => void) | undefined,
  readFailure: undefined as Error | undefined,
  onLimits: undefined as (() => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const isLimits = args[0] === LIMITS_PATH;
      if (isLimits) closeState.onLimits?.();
      const handle = await fs.open(
        isLimits ? closeState.kernelReport : args[0],
        args[1],
        args[2],
      );
      if (args[0] !== closeState.path) return handle;
      const close = handle.close.bind(handle);
      if (closeState.readFailure !== undefined)
        handle.read = async () => {
          throw closeState.readFailure;
        };
      handle.close = async () => {
        await closeState.onClosing?.();
        if (closeState.failures > 0) {
          closeState.failures--;
          throw new Error("injected EVM artifact descriptor close failure");
        }
        await close();
        closeState.onClosed?.();
      };
      return handle;
    },
  };
});

import { EvmoleInterfaceProvider } from "../../../src/evm/EvmoleInterfaceProvider.js";
import { SIMULATED_LINUX_X64 } from "../../fixtures/simulatedHost.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { waitForProviderProcessReady } from "../../fixtures/providerProcess.js";
import { EvmInterfaceService } from "../../../src/application/evm/EvmInterfaceService.js";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

let limitsWorkspace = "";
beforeAll(async () => {
  limitsWorkspace = await mkdtemp(join(tmpdir(), "rea-evm-kernel-limits-"));
  closeState.kernelReport = join(limitsWorkspace, "limits");
  await writeFile(closeState.kernelReport, limitReport);
});
afterAll(async () => {
  closeState.kernelReport = "";
  await rm(limitsWorkspace, { recursive: true, force: true });
});

type EvmLaunch = Parameters<typeof answeringLimiterProbes>[0];
type EvmSpawn = Parameters<EvmLaunch>[0];
type EvmRuntimeFactory = NonNullable<
  ConstructorParameters<typeof EvmoleInterfaceProvider>[2]
>;

const evmProvider = (
  options: {
    launch?: EvmLaunch;
    createRuntime?: EvmRuntimeFactory;
    environment?: NodeJS.ProcessEnv;
  } = {},
) => {
  const provider = new EvmoleInterfaceProvider(
    options.environment ?? { REA_EVM_PRLIMIT_COMMAND: process.execPath },
    options.launch === undefined
      ? undefined
      : answeringLimiterProbes(options.launch),
    options.createRuntime,
    SIMULATED_LINUX_X64,
  );
  onTestFinished(() => provider.close().catch(() => undefined));
  return provider;
};
const selectedHex = async () => {
  const input = join(
    await createTestTempDirectory("rea-evm-cleanup-"),
    "selected.hex",
  );
  await writeFile(input, "0x60006000f3\n");
  return input;
};
const workerRequest = async (spawn: EvmSpawn) =>
  JSON.parse(await readFile(spawn.arguments.at(-1)!, "utf8")) as {
    reply_path: string;
    failure_marker_path: string;
  };
const runNode = (spawn: EvmSpawn, script: string, ...args: string[]) =>
  spawnOwnedProviderProcess({
    ...spawn,
    command: process.execPath,
    arguments: ["-e", script, ...args],
  });
const ownedCleanup = (
  launched: Awaited<ReturnType<typeof spawnOwnedProviderProcess>>,
) => launched.cleanup ?? (() => cleanupOwnedProcessGroup(launched.ownership));
const closeFailureOf = async (provider: EvmoleInterfaceProvider) => {
  const failure: unknown = await provider.close().catch((cause) => cause);
  if (!(failure instanceof AnalysisError))
    throw new Error("Expected close to report retained cleanup");
  return failure;
};

let injectingRefusals = true;
beforeEach(() => {
  injectingRefusals = true;
});

const refusingRoot = (
  refusals: number,
  onClose?: (attempt: number) => void,
) => {
  const root = {
    path: "",
    attempts: 0,
    create: async () => {
      const runtime = await PrivateRuntimeRoot.create({
        prefix: "rea-evm-cleanup-root-",
      });
      root.path = runtime.path;
      return {
        path: runtime.path,
        close: async () => {
          root.attempts++;
          onClose?.(root.attempts);
          if (injectingRefusals && root.attempts <= refusals)
            throw new Error("injected root close refusal");
          await runtime.close();
        },
      };
    },
  };
  return root;
};

afterEach(() => {
  injectingRefusals = false;
  Object.assign(closeState, {
    path: "",
    failures: 0,
    onClosed: undefined,
    onClosing: undefined,
    readFailure: undefined,
    onLimits: undefined,
  });
});

it.each(["completed", "invalid", "cancelled"] as const)(
  "retains and retries the limit descriptor after %s admission",
  async (scenario) => {
    const controller = new AbortController();
    const reason = { requested: "stop at limit descriptor close" };
    const createRuntime = vi.fn(async () => {
      throw new Error("Worker must not start before its limits are admitted");
    });
    const provider = evmProvider({ createRuntime });
    closeState.path = LIMITS_PATH;
    closeState.failures = 2;
    if (scenario === "invalid")
      await writeFile(
        closeState.kernelReport,
        limitReport.replace("seconds", "bytes"),
      );
    if (scenario === "cancelled")
      closeState.onClosing = () => controller.abort(reason);
    try {
      const outcome = await provider.inspect(
        { path: "/selected.hex", encoding: "hex" },
        { signal: controller.signal },
      );
      if (outcome.ok)
        throw new Error("Expected limit descriptor cleanup failure");
      expect(outcome.error.cleanupResources).toEqual([LIMITS_PATH]);
      expect(outcome.error.cleanupIncomplete).toBe(true);
      if (scenario === "invalid")
        expect(outcome.error.cleanupPrimary?.message).toContain(
          "Malformed inherited Linux resource limit: Max cpu time.",
        );
      if (scenario === "cancelled")
        expect(outcome.error.cleanupPrimary?.cause).toBe(reason);
      await expect(provider.close()).rejects.toMatchObject({
        cleanupIncomplete: true,
        cleanupResources: [LIMITS_PATH],
      });
      await provider.close();
      expect(outcome.error.cleanupIncomplete).toBe(false);
      expect(createRuntime).not.toHaveBeenCalled();
    } finally {
      closeState.path = "";
      closeState.failures = 0;
      closeState.onClosing = undefined;
      await provider.close();
      await writeFile(closeState.kernelReport, limitReport);
    }
  },
);

it.each(["pre-aborted", "admission", "close"] as const)(
  "preserves opaque caller reasons through service cancellation at %s",
  async (stage) => {
    const input = await selectedHex();
    const createRuntime = vi.fn(async () => {
      throw new Error("Worker must not start");
    });
    const provider = evmProvider({ createRuntime });
    for (const reason of [
      null,
      "caller stopped",
      { requested: "stop" },
      new Error("caller stopped"),
      new AnalysisCancelledError("foreign", {
        cleanup: { reason: "foreign owner", resources: ["foreign-resource"] },
      }),
    ]) {
      const controller = new AbortController();
      let closed = false;
      closeState.path = input;
      closeState.onLimits =
        stage === "admission" ? () => controller.abort(reason) : undefined;
      closeState.onClosed = () => {
        closed = true;
        if (stage === "close") controller.abort(reason);
      };
      if (stage === "pre-aborted") controller.abort(reason);
      const result = await new EvmInterfaceService(provider).inspect(
        { path: input, encoding: "hex" },
        { signal: controller.signal },
      );
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(reason);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(result.error.cleanupResources).toEqual([]);
      expect(closed).toBe(stage === "close");
      expect(createRuntime).not.toHaveBeenCalled();
    }
  },
);

it.each([
  "completed",
  "malformed-reply",
  "cancelled-cleanup",
  "physical-before-late-cancel",
] as const)(
  "updates a returned cleanup error after later root release: %s",
  async (scenario) => {
    const input = await selectedHex();
    const controller = new AbortController();
    const abortReason = { requested: "cancel during root cleanup" };
    const root = refusingRoot(2, (attempt) => {
      if (attempt > 1) return;
      if (scenario === "cancelled-cleanup") controller.abort(abortReason);
      if (scenario === "physical-before-late-cancel")
        setImmediate(() => controller.abort(abortReason));
    });
    const provider = evmProvider({
      launch: async (spawn) => {
        const request = await workerRequest(spawn);
        if (
          scenario === "malformed-reply" ||
          scenario === "physical-before-late-cancel"
        )
          await writeFile(request.reply_path, "malformed worker reply");
        else {
          await writeFile(request.reply_path, emptyEvmoleReplyJson());
        }
        return runNode(
          spawn,
          'process.stderr.write("controlled worker complete")',
        );
      },
      createRuntime: root.create,
    });

    const result = await provider.inspect(
      { path: input, encoding: "hex" },
      scenario === "cancelled-cleanup" ||
        scenario === "physical-before-late-cancel"
        ? { signal: controller.signal }
        : undefined,
    );
    if (result.ok) throw new Error("Expected the first root close to fail");
    const originalError = result.error;
    if (scenario === "physical-before-late-cancel")
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(originalError.cleanupIncomplete).toBe(true);
    expect(originalError.cleanupResources).toContain(root.path);
    if (scenario === "cancelled-cleanup")
      expect(originalError.cleanupPrimary?.cause).toBe(abortReason);
    if (scenario === "physical-before-late-cancel")
      expect(originalError.cleanupPrimary?.cleanupIncomplete).not.toBe(true);
    const closeFailure = await closeFailureOf(provider);
    expect(closeFailure).toMatchObject({ cleanupIncomplete: true });

    expect(closeFailure.cleanupResources).toContain(root.path);
    expect(root.attempts).toBe(2);
    await provider.close();
    expect(root.attempts).toBe(3);
    await expect(stat(root.path)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(originalError.cleanupIncomplete).toBe(false);
    expect(originalError.cleanupResources).toEqual([]);
    expect(closeFailure.cleanupIncomplete).toBe(false);
    expect(closeFailure.cleanupResources).toEqual([]);
    expect(projectAnalysisError(originalError).code).toBe(
      scenario === "cancelled-cleanup"
        ? "cancelled"
        : scenario === "malformed-reply" ||
            scenario === "physical-before-late-cancel"
          ? "unreadable_output"
          : "execution_failure",
    );
  },
);

it("cancels EVM inspection while a retained descriptor cleanup is running", async () => {
  const input = await selectedHex();
  closeState.path = input;
  closeState.failures = 1;
  let closeAttempts = 0;
  let retryStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    retryStarted = resolve;
  });
  let releaseRetry: (() => void) | undefined;
  const retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  closeState.onClosing = () => {
    closeAttempts++;
    if (closeAttempts !== 2) return;
    retryStarted?.();
    return retryGate;
  };
  const provider = evmProvider({});
  const first = await provider.inspect({ path: input, encoding: "hex" });
  if (first.ok) throw new Error("Expected an artifact descriptor failure");
  expect(first.error.cleanupIncomplete).toBe(true);
  expect(first.error.cleanupResources).toEqual([input]);
  expect(closeAttempts).toBe(1);
  const controller = new AbortController();
  const reason = new Error("caller cancelled while descriptor cleanup retries");
  const inspection = provider.inspect(
    { path: input, encoding: "hex" },
    { signal: controller.signal },
  );
  await started;
  controller.abort(reason);
  const outcome = await Promise.race([
    inspection,
    new Promise<"waiting">((resolve) =>
      setTimeout(() => resolve("waiting"), 100),
    ),
  ]);
  try {
    if (outcome === "waiting")
      throw new Error(
        "Inspection waited for retained cleanup after cancellation",
      );
    if (outcome.ok) throw new Error("Expected cancellation");
    expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
    expect(outcome.error.cause).toBe(reason);
  } finally {
    releaseRetry?.();
    await inspection;
    await provider.close();
  }
});

it("keeps descriptor cleanup in close aggregates until the exact file lease releases", async () => {
  const input = await selectedHex();
  closeState.path = input;
  closeState.failures = 2;
  const provider = evmProvider({});
  const result = await provider.inspect({ path: input, encoding: "hex" });
  if (result.ok) throw new Error("Expected an artifact descriptor failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.partialObservation).toEqual({
    kind: "file-snapshot-hash",
    path: input,
    sha256: createHash("sha256").update("0x60006000f3\n").digest("hex"),
    bytes: 13,
  });
  const aggregate = await closeFailureOf(provider);
  expect(aggregate).toMatchObject({
    cleanupIncomplete: true,
    cleanupResources: [input],
  });

  expect(result.error.cleanupIncomplete).toBe(true);
  await provider.close();
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(result.error.cleanupResources).toEqual([]);
  expect(aggregate.cleanupIncomplete).toBe(false);
  expect(aggregate.cleanupResources).toEqual([]);
});

it("keeps a mixed root and reply-descriptor aggregate pending until both owners release", async () => {
  const input = await selectedHex();
  let replyPath = "";
  const root = refusingRoot(3);
  const provider = evmProvider({
    launch: async (spawn) => {
      const request = await workerRequest(spawn);
      replyPath = request.reply_path;
      closeState.path = replyPath;
      closeState.failures = 2;
      await writeFile(replyPath, "malformed worker reply");
      return runNode(
        spawn,
        'process.stderr.write("controlled worker complete")',
      );
    },
    createRuntime: root.create,
  });
  const result = await provider.inspect({ path: input, encoding: "hex" });
  if (result.ok) throw new Error("Expected reply descriptor cleanup failure");
  const original = result.error;
  expect(original.cleanupIncomplete).toBe(true);
  expect(original.cleanupResources).toContain(root.path);
  expect(original.cleanupResources).toContain(replyPath);

  const firstAggregate = await closeFailureOf(provider);
  expect(firstAggregate).toMatchObject({ cleanupIncomplete: true });

  expect(firstAggregate.cleanupResources).toContain(root.path);
  expect(firstAggregate.cleanupResources).toContain(replyPath);

  await expect(provider.close()).rejects.toMatchObject({
    cleanupIncomplete: true,
    cleanupResources: [root.path],
  });
  expect(firstAggregate.cleanupIncomplete).toBe(true);
  expect(firstAggregate.cleanupResources).toEqual([root.path]);
  expect(original.cleanupIncomplete).toBe(true);
  expect(original.cleanupResources).toEqual([root.path]);

  await provider.close();
  expect(firstAggregate.cleanupIncomplete).toBe(false);
  expect(firstAggregate.cleanupResources).toEqual([]);
  expect(original.cleanupIncomplete).toBe(false);
  expect(original.cleanupResources).toEqual([]);
});

it("releases a retained process independently while a root cleanup retry remains pending", async () => {
  const input = await selectedHex();
  let cleanupAttempts = 0;
  let allowProcessCleanup = false;
  const root = refusingRoot(1);
  const provider = evmProvider({
    launch: async (spawn) => {
      const request = await workerRequest(spawn);
      await writeFile(request.reply_path, emptyEvmoleReplyJson());
      const launched = await runNode(
        spawn,
        'process.stderr.write("worker complete")',
      );
      const cleanup = ownedCleanup(launched);
      return {
        ...launched,
        cleanup: async () => {
          cleanupAttempts++;
          if (injectingRefusals && !allowProcessCleanup)
            throw new Error("injected retained process cleanup failure");
          return cleanup();
        },
      };
    },
    createRuntime: root.create,
  });
  const result = await provider.inspect({ path: input, encoding: "hex" });
  if (result.ok) throw new Error("Expected retained process cleanup failure");
  const original = result.error;
  expect(original.cleanupIncomplete).toBe(true);
  expect(original.cleanupResources).toContain(root.path);
  expect(original.partialObservation).toMatchObject({
    normalized_result: {
      bytecode: { hex: "60006000f3" },
      evidence_kind: "inferred",
    },
  });

  allowProcessCleanup = true;
  const firstClose = await closeFailureOf(provider);
  expect(firstClose).toMatchObject({
    cleanupIncomplete: true,
    cleanupResources: [root.path],
  });
  expect(cleanupAttempts).toBe(2);
  expect(root.attempts).toBe(1);
  expect(original.cleanupIncomplete).toBe(true);
  expect(original.cleanupResources).toEqual([root.path]);

  await provider.close();
  expect(original.cleanupIncomplete).toBe(false);
  expect(original.cleanupResources).toEqual([]);
  expect(cleanupAttempts).toBe(2);
  await expect(stat(root.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("preserves an active cancellation through denied owned-group cleanup and later retry", async () => {
  const input = await selectedHex();
  const controller = new AbortController();
  const abortReason = { requested: "cancel the owned EVM worker" };
  let pid: number | undefined;
  let cleanupAttempts = 0;
  const root = refusingRoot(1);
  const provider = evmProvider({
    launch: async (spawn) => {
      const launched = await runNode(
        spawn,
        'process.stdout.write("ready\\n");setInterval(()=>undefined,1000)',
      );
      pid = launched.process.pid;
      await waitForProviderProcessReady(launched.process);
      setImmediate(() => controller.abort(abortReason));
      const cleanup = ownedCleanup(launched);
      return {
        ...launched,
        cleanup: async () => {
          cleanupAttempts++;
          if (cleanupAttempts === 1)
            throw new Error("injected owned-group cleanup refusal");
          return cleanup();
        },
      };
    },
    createRuntime: root.create,
  });
  const result = await provider.inspect(
    { path: input, encoding: "hex" },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected cancelled worker cleanup failure");
  const original = result.error;
  expect(original.cleanupIncomplete).toBe(true);
  expect(original.cleanupResources).toContain(root.path);
  expect(original.cleanupPrimary?.cause).toBe(abortReason);
  if (pid === undefined) throw new Error("Owned worker pid was not captured");
  const ownedPid = pid;
  await expectProcessRunning(ownedPid);

  const firstClose = await closeFailureOf(provider);
  expect(firstClose).toMatchObject({
    cleanupIncomplete: true,
    cleanupResources: [root.path],
  });
  expect(cleanupAttempts).toBe(2);
  expect(original.cleanupResources).toEqual([root.path]);
  expect(await processHasStopped(ownedPid)).toBe(true);

  await provider.close();
  expect(original.cleanupIncomplete).toBe(false);
  expect(original.cleanupResources).toEqual([]);
  expect(projectAnalysisError(original).category).toBe("cancelled");
  expect(original.cleanupPrimary?.cause).toBe(abortReason);
  expect(cleanupAttempts).toBe(2);
  await expect(stat(root.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  "valid-close-failure",
  "valid-cancel",
  "valid-cancel-close-failure",
  "malformed-cancel",
  "wrong-version",
  "wrong-identity",
  "refusal",
  "physical-cancel",
] as const)(
  "retains validated reply ownership through finalization: %s",
  async (scenario) => {
    const input = await selectedHex();
    const controller = new AbortController();
    const reason = { requested: "stop during reply close" };
    let replyPath = "";
    const provider = evmProvider({
      launch: async (spawn) => {
        const request = await workerRequest(spawn);
        replyPath = request.reply_path;
        closeState.path = replyPath;
        closeState.failures = scenario.endsWith("cancel") ? 0 : 1;
        closeState.onClosed = scenario.endsWith("cancel")
          ? () => controller.abort(reason)
          : undefined;
        if (
          scenario === "valid-cancel-close-failure" ||
          scenario === "physical-cancel"
        ) {
          closeState.failures = 1;
          closeState.onClosing = () => controller.abort(reason);
        }
        if (scenario === "physical-cancel")
          closeState.readFailure = Object.assign(
            new Error("physical EIO reply read"),
            { code: "EIO" },
          );
        const bytes = Buffer.from("60006000f3", "hex");
        const reply =
          scenario === "refusal"
            ? { ok: false, reason: "malformed", message: "invalid carrier" }
            : {
                ok: true,
                version:
                  scenario === "wrong-version" ? "0.0.0" : EVMOLE_VERSION,
                bytecode: {
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  bytes: bytes.length,
                  hex:
                    scenario === "wrong-identity"
                      ? "00"
                      : bytes.toString("hex"),
                },
                raw: { functions: [] },
              };
        await writeFile(
          replyPath,
          scenario === "malformed-cancel" ? "malformed" : JSON.stringify(reply),
        );
        return runNode(spawn, "");
      },
    });
    const result = await provider.inspect(
      { path: input, encoding: "hex" },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected descriptor finalization failure");
    const original = result.error;
    if (scenario.startsWith("valid")) {
      expect(original.partialObservation).toMatchObject({
        normalized_result: {
          artifact: { path: input, bytes: 13 },
          bytecode: { hex: "60006000f3" },
        },
      });
      if (scenario === "valid-cancel") {
        expect(original).toBeInstanceOf(AnalysisCancelledError);
        expect(original.cause).toBe(reason);
      }
      if (scenario === "valid-cancel-close-failure") {
        expect(original.cause).toBeInstanceOf(AggregateError);
        const cancellation = (original.cause as AggregateError)
          .errors[0] as AnalysisCancelledError;
        expect(cancellation).toBeInstanceOf(AnalysisCancelledError);
        expect(cancellation.cause).toBe(reason);
      }
    } else {
      expect(original.partialObservation).toBeUndefined();
      const projection = projectAnalysisError(original);
      if (scenario === "malformed-cancel") {
        expect(projection).toMatchObject({
          code: "unreadable_output",
          details: {
            diagnostics: { reply_finalization_error: { code: "cancelled" } },
          },
        });
        const finalization = projection.details?.diagnostics as {
          reply_finalization_error: { details?: Record<string, unknown> };
        };
        expect(
          finalization.reply_finalization_error.details,
        ).not.toHaveProperty("captured_output");
      }
      const projected = JSON.stringify(projection);
      expect(projected).toContain(
        scenario === "refusal"
          ? "invalid carrier"
          : scenario === "wrong-identity"
            ? "does not match"
            : scenario === "physical-cancel"
              ? "physical EIO reply read"
              : "Owned interface worker reply failed",
      );
      if (scenario === "malformed-cancel" || scenario === "physical-cancel")
        expect(projected).toContain("unreadable_output");
    }
    expect(original.cleanupIncomplete).toBe(
      !scenario.endsWith("cancel") || scenario === "physical-cancel",
    );
    if (original.cleanupIncomplete)
      expect(original.cleanupResources).toContain(replyPath);
    await provider.close();
    expect(original.cleanupIncomplete).toBe(false);
    expect(original.cleanupResources).toEqual([]);
  },
);

it.each(["physical-read", "completed-late-cancel"] as const)(
  "retains only completed caller carrier identity: %s",
  async (scenario) => {
    const input = await selectedHex();
    const controller = new AbortController();
    const reason = { requested: "stop during carrier close" };
    closeState.path = input;
    closeState.failures = 2;
    closeState.onClosing = () => controller.abort(reason);
    if (scenario === "physical-read")
      closeState.readFailure = Object.assign(
        new Error("physical carrier EIO"),
        { code: "EIO" },
      );
    const createRuntime = vi.fn(async () => {
      throw new Error("Worker must not start");
    });
    const provider = evmProvider({ createRuntime });
    const result = await provider.inspect(
      { path: input, encoding: "hex" },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected carrier finalization failure");
    const original = result.error;
    expect(createRuntime).not.toHaveBeenCalled();
    if (scenario === "physical-read") {
      expect(original.partialObservation).toBeUndefined();
      expect(original).not.toBeInstanceOf(AnalysisCancelledError);
      expect(JSON.stringify(projectAnalysisError(original))).toContain(
        "physical carrier EIO",
      );
    } else {
      expect(original).toBeInstanceOf(AnalysisCancelledError);
      expect(original.cause).toBe(reason);
      expect(original.partialObservation).toMatchObject({
        kind: "file-snapshot-hash",
        path: input,
        bytes: 13,
      });
    }
    await expect(provider.close()).rejects.toMatchObject({
      cleanupIncomplete: true,
      cleanupResources: [input],
    });
    expect(original.cleanupIncomplete).toBe(true);
    await provider.close();
    expect(original.cleanupIncomplete).toBe(false);
    expect(original.cleanupResources).toEqual([]);
  },
);

it.each([
  "valid-denied",
  "malformed-denied",
  "physical-read",
  "valid-clean",
  "wrong-exit",
  "signal-exit",
  "unresolved-process",
] as const)(
  "preserves exact reserved-exit marker receipt and cleanup: %s",
  async (scenario) => {
    const input = await selectedHex();
    let markerPath = "";
    let markerCloseAttempts = 0;
    let allowProcessCleanup = scenario !== "unresolved-process";
    const deniedDescriptor =
      scenario.endsWith("denied") || scenario === "physical-read";
    const provider = evmProvider({
      launch: async (spawn) => {
        const request = await workerRequest(spawn);
        markerPath = request.failure_marker_path;
        closeState.path = markerPath;
        closeState.failures = deniedDescriptor ? 2 : 0;
        closeState.onClosing = () => {
          markerCloseAttempts++;
        };
        if (scenario === "physical-read")
          closeState.readFailure = Object.assign(
            new Error("physical marker EIO"),
            { code: "EIO" },
          );
        const launched = await runNode(
          spawn,
          "require('node:fs').writeFileSync(process.argv[1],process.argv[2]); process.stderr.write('controlled marker worker diagnostic'); if(process.argv[3]==='signal') process.kill(process.pid,'SIGTERM'); else process.exit(Number(process.argv[3]));",
          markerPath,
          scenario === "malformed-denied" ? "X" : "F",
          scenario === "wrong-exit"
            ? "75"
            : scenario === "signal-exit"
              ? "signal"
              : "76",
        );
        const cleanup = ownedCleanup(launched);
        return {
          ...launched,
          cleanup: async () => {
            if (injectingRefusals && !allowProcessCleanup)
              throw new Error("controlled unresolved worker cleanup");
            return cleanup();
          },
        };
      },
    });
    const result = await provider.inspect({ path: input, encoding: "hex" });
    if (result.ok) throw new Error("Expected reserved worker failure");
    const original = result.error;
    expect(original.partialObservation).toBeUndefined();
    expect(JSON.stringify(projectAnalysisError(original))).toContain(
      "controlled marker worker diagnostic",
    );
    if (deniedDescriptor) {
      expect(original.cleanupIncomplete).toBe(true);
      expect(original.cleanupResources).toContain(markerPath);
      await expect(provider.close()).rejects.toMatchObject({
        cleanupIncomplete: true,
      });
      expect(original.cleanupIncomplete).toBe(true);
      await provider.close();
      expect(original.cleanupIncomplete).toBe(false);
      expect(original.cleanupResources).toEqual([]);
      expect(markerCloseAttempts).toBe(3);
    } else if (scenario === "unresolved-process") {
      expect(markerCloseAttempts).toBe(0);
      expect(original.cleanupIncomplete).toBe(true);
      allowProcessCleanup = true;
      await provider.close();
    }
    expect(projectAnalysisError(original).code).toBe(
      scenario.startsWith("valid")
        ? "resource_constraint"
        : "execution_failure",
    );
    if (scenario === "malformed-denied" || scenario === "physical-read")
      expect(JSON.stringify(projectAnalysisError(original))).toContain(
        '"verified":false',
      );
    if (scenario === "wrong-exit" || scenario === "signal-exit")
      expect(markerCloseAttempts).toBe(0);
  },
);

it("keeps the selected limiter and child environment together while later inspections reconfigure", async () => {
  const input = await selectedHex();
  const limiter = join(
    await createTestTempDirectory("rea-evm-limiter-"),
    "selected-limiter",
  );
  const { symlink } = await import("node:fs/promises");
  await symlink(process.execPath, limiter);
  const environment = {
    REA_EVM_PRLIMIT_COMMAND: limiter,
    REA_ENV_MARKER: "first",
  };
  let expectedLimiter = limiter;
  closeState.onLimits = () => {
    environment.REA_EVM_PRLIMIT_COMMAND = "/missing-limiter";
    environment.REA_ENV_MARKER = "changed-during-inspection";
  };
  const provider = evmProvider({
    launch: async (spawn) => {
      expect(spawn.command).toBe(expectedLimiter);
      return runNode(
        spawn,
        "process.stdout.write(process.env.REA_ENV_MARKER, () => { process.exitCode = 9; })",
      );
    },
    environment,
  });
  for (const marker of ["first", "second"]) {
    if (marker === "second") {
      expectedLimiter = process.execPath;
      environment.REA_EVM_PRLIMIT_COMMAND = process.execPath;
      environment.REA_ENV_MARKER = marker;
    }
    const result = await provider.inspect({ path: input, encoding: "hex" });
    if (result.ok) throw new Error("Expected inert worker failure");
    expect(result.error.capturedOutput?.stdout).toBe(marker);
  }
});

it.each([
  ["the caller's own abort error", "own", true],
  ["an abort error carrying another reason", "foreign", false],
  ["a reasonless AbortError", "reasonless", false],
] as const)(
  "counts %s from the worker launch as cancellation: %s",
  async (_label, thrown, cancelled) => {
    const input = await selectedHex();
    const controller = new AbortController();
    const callerReason = { requested: "stop inspection" };
    const provider = evmProvider({
      launch: async () => {
        controller.abort(callerReason);
        throw thrown === "reasonless"
          ? new DOMException("Aborted elsewhere", "AbortError")
          : Object.assign(new Error("The operation was aborted"), {
              name: "AbortError",
              code: "ABORT_ERR",
              cause:
                thrown === "own"
                  ? callerReason
                  : { requested: "another owner's deadline" },
            });
      },
    });
    const result = await provider.inspect(
      { path: input, encoding: "hex" },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected the launch to fail");
    if (cancelled) {
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(callerReason);
    } else expect(result.error).not.toBeInstanceOf(AnalysisCancelledError);
  },
);
