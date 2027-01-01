import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { afterEach, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import type { AgentEnvComputer } from "../../desktop/AgentEnvComputer.js";
import { ComputerHelper } from "../../desktop/AgentEnvComputerHelper.js";
import { readHostFile } from "../../desktop/HostFileRead.js";
import { DesktopBuildComputers } from "./DesktopBuildComputers.js";
import { DesktopBuildSecrets, typeSecret } from "./DesktopBuildSecrets.js";

const FIRST = "e-Plum7-Kite-Throwaway-42";

const injection = vi.hoisted(() => ({
  path: "",
  remaining: 0,
  hold: undefined as (() => Promise<void>) | undefined,
  opened: [] as { close(): Promise<void> }[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const file = await actual.open(...args);
      if (args[0] === injection.path) {
        injection.opened.push(file);
        const close = file.close.bind(file);
        file.close = async () => {
          if (injection.remaining > 0) {
            injection.remaining--;
            throw new Error("close failed");
          }
          if (injection.hold !== undefined) await injection.hold();
          await close();
        };
      }
      return file;
    },
  };
});

afterEach(async () => {
  injection.path = "";
  injection.remaining = 0;
  injection.hold = undefined;
  await Promise.all(injection.opened.splice(0).map((file) => file.close()));
  vi.restoreAllMocks();
});

const folder = async () => {
  const directory = join(await createTestTempDirectory("secrets-"), "s");
  await mkdir(directory, { mode: 0o700 });
  return directory;
};

const writeSecret = async (directory: string, handle: string, text: string) => {
  await writeFile(join(directory, handle), text);
  await chmod(join(directory, handle), 0o600);
};

const failCloses = (directory: string, count: number) => {
  injection.path = join(directory, "master");
  injection.remaining = count;
};

const cancelledOutcome = async <Value>(
  operation: Promise<Value>,
  boundary: string,
): Promise<Value> => {
  const outcome = await Promise.race([
    operation.then(
      (value) => ({ kind: "settled", value }) as const,
      (cause: unknown) => ({ kind: "failed", cause }) as const,
    ),
    nextTurn({ kind: "waiting" } as const),
  ]);
  if (outcome.kind === "waiting") throw new Error(boundary);
  if (outcome.kind === "failed") throw outcome.cause;
  return outcome.value;
};

it("cancels type_secret while REA retries a retained secret-file close", async () => {
  const directory = await folder();
  await writeSecret(directory, "master", FIRST);
  const secrets = new DesktopBuildSecrets(directory);
  failCloses(directory, 1);
  const first = await secrets.resolve("master");
  if (first.ok || !(first.error instanceof AnalysisError))
    throw new Error("expected cleanup failure");

  const gate = phaseGate();
  injection.hold = () => gate.hold();
  const controller = new AbortController();
  const reason = new Error("cancelled during retained secret close");
  const callTool = vi.fn(async () => ({
    isError: false,
    content: [],
    structured: null,
  }));
  const computer: Pick<AgentEnvComputer, "callTool"> = { callTool };
  const typed = typeSecret(secrets, computer, "master", controller.signal);
  try {
    await gate.reached(typed, "retained secret close");
    controller.abort(reason);
    const outcome = await cancelledOutcome(
      typed,
      "type_secret waited for the retained secret close",
    );
    expect(outcome.outcome).toBe("refused");
    const answer = outcome.answer("computer-1", 0);
    if (answer.ok) throw new Error("expected cancellation");
    expect(answer.error).toBeInstanceOf(AnalysisCancelledError);
    expect(projectAnalysisError(answer.error).code).toBe("cancelled");
    expect(answer.error.cause).toBe(reason);
    expect(callTool).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    injection.hold = undefined;
    gate.release();
    await typed.catch(() => {});
  }
  await secrets.close();
});

it("cancels the export secret scan while REA retries a retained secret-file close", async () => {
  const directory = await folder();
  await writeSecret(directory, "master", FIRST);
  const secrets = new DesktopBuildSecrets(directory);
  failCloses(directory, 1);
  const first = await secrets.resolve("master");
  if (first.ok || !(first.error instanceof AnalysisError))
    throw new Error("expected cleanup failure");

  const gate = phaseGate();
  injection.hold = () => gate.hold();
  const controller = new AbortController();
  const reason = new Error("cancelled during retained secret close");
  const reading = secrets.all(controller.signal);
  try {
    await gate.reached(reading, "retained secret close");
    controller.abort(reason);
    const outcome = await cancelledOutcome(
      reading,
      "secret scan waited for the retained secret close",
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(outcome).toBeInstanceOf(AnalysisCancelledError);
    if (!(outcome instanceof AnalysisCancelledError))
      throw new Error("expected cancellation");
    expect(outcome.cause).toBe(reason);
    expect(projectAnalysisError(outcome).code).toBe("cancelled");
  } finally {
    controller.abort();
    injection.hold = undefined;
    gate.release();
    await reading.catch(() => {});
  }
  await secrets.close();
});

it("cancels start_build_computer settings while REA retries a retained secret-file close", async () => {
  const config = await createTestTempDirectory("xdg-config-");
  const directory = join(config, "rea", "build-secrets");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeSecret(directory, "master", FIRST);
  const computers = new DesktopBuildComputers(
    {
      XDG_CONFIG_HOME: config,
      REA_AGENT_ENV_COMMAND: "/runner",
      REA_DOCKER_COMMAND: "/docker",
    },
    readHostFile,
  );
  vi.spyOn(ComputerHelper, "spawn").mockRejectedValue(
    new Error("start must not reach the computer helper"),
  );
  failCloses(directory, 1);
  const first = await computers.start(
    {
      source: {
        kind: "bundle",
        path: "/bundle",
        settings: { TOKEN: "master" },
      },
    },
    new AbortController().signal,
  );
  if (first.ok) throw new Error("expected cleanup failure");

  const gate = phaseGate();
  injection.hold = () => gate.hold();
  const controller = new AbortController();
  const reason = new Error("cancelled during retained secret close");
  const starting = computers.start(
    {
      source: {
        kind: "bundle",
        path: "/bundle",
        settings: { TOKEN: "master" },
      },
    },
    controller.signal,
  );
  try {
    await gate.reached(starting, "retained secret close");
    controller.abort(reason);
    const outcome = await cancelledOutcome(
      starting,
      "start_build_computer waited for the retained secret close",
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected cancellation");
    expect(outcome.error).toBeInstanceOf(AnalysisCancelledError);
    expect(projectAnalysisError(outcome.error).code).toBe("cancelled");
    expect(outcome.error.cause).toBe(reason);
    expect(ComputerHelper.spawn).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    injection.hold = undefined;
    gate.release();
    await starting.catch(() => {});
    await computers.closeAll();
  }
});

it("cancels keeping a withheld secret while REA retries a retained secret-file close", async () => {
  const directory = await folder();
  await writeSecret(directory, "master", FIRST);
  const secrets = new DesktopBuildSecrets(directory);
  failCloses(directory, 1);
  const first = await secrets.resolve("master");
  if (first.ok || !(first.error instanceof AnalysisError))
    throw new Error("expected cleanup failure");

  const gate = phaseGate();
  injection.hold = () => gate.hold();
  const controller = new AbortController();
  const reason = new Error("cancelled during retained secret close");
  const keeping = secrets.keep(
    "next",
    Buffer.from("next-value"),
    controller.signal,
  );
  try {
    await gate.reached(keeping, "retained secret close");
    controller.abort(reason);
    const outcome = await cancelledOutcome(
      keeping,
      "keeping a secret waited for the retained secret close",
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(outcome).toBeInstanceOf(AnalysisCancelledError);
    if (!(outcome instanceof AnalysisCancelledError))
      throw new Error("expected cancellation");
    expect(outcome.cause).toBe(reason);
    expect(outcome.operation).toBe("export_build_environment");
    expect(projectAnalysisError(outcome).code).toBe("cancelled");
  } finally {
    controller.abort();
    injection.hold = undefined;
    gate.release();
    await keeping.catch(() => {});
  }
  await secrets.close();
  await expect(readdir(directory)).resolves.not.toContain("next");
});
