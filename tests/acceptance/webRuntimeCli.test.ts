import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { parseEvidence } from "../../src/domain/evidence.js";
import { webEventListenersSchema } from "../../src/domain/webEventListeners.js";
import { startRuntimeBrowser } from "../fixtures/webRuntime.js";
// distinct-adapter: CLI checks matching browser execution progress arming, canonical observation duration bounds, default native CDP composition and SIGINT cleanup. MCP boundary checks SDK schema advertisement, instrumentation effects, session-owned inline runtime evidence and provider progress for observe_web_execution.

const entrypoint = fileURLToPath(
  new URL("../../scripts/rea.mjs", import.meta.url),
);
const environment = () => ({
  ...process.env,
  REA_LOG_LEVEL: "silent",
  HOPPER_LAUNCHER_PATH: "/rea-unconfigured-provider/hopper",
});

const executionProgress = z.object({
  rea_progress: z.object({
    phase: z.literal("browser_execution"),
    completed: z.literal(1),
  }),
});

const executionReadyReader = () => {
  let pending = "";
  return (chunk: string): boolean => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    return lines.some((line) => {
      try {
        return executionProgress.safeParse(JSON.parse(line)).success;
      } catch {
        return false;
      }
    });
  };
};

it("arms only for a complete matching browser execution progress event", () => {
  const ready = executionReadyReader();
  expect(
    ready('{"rea_progress":{"phase":"browser_execution","completed":0}}\n'),
  ).toBe(false);
  expect(ready('{"rea_progress":{"phase":"other","completed":1}}\n')).toBe(
    false,
  );
  expect(
    ready('{"rea_progress":{"phase":"browser_execution","completed":10}}\n'),
  ).toBe(false);
  expect(ready('other stderr\n{"rea_progress":{"phase":"browser_')).toBe(false);
  expect(ready('execution","completed":1}}\n')).toBe(true);
});

it("advertises the canonical observation duration bounds through the compiled CLI", async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [entrypoint, "observe-web-execution", "--schema", "--json"],
    { env: environment(), timeout: 20_000 },
  );
  const observationMs = (
    JSON.parse(stdout) as {
      options: {
        properties: Record<string, Parameters<Ajv2020["compile"]>[0]>;
      };
    }
  ).options.properties.observationMs;
  if (observationMs === undefined)
    throw new Error("observe-web-execution advertises no observationMs");
  expect(observationMs).toMatchObject({
    default: 10_000,
    anyOf: [
      {
        type: "integer",
        minimum: 1,
        maximum: 2_147_483_647,
      },
      { type: "string" },
    ],
  });
  const validate = new Ajv2020({ strict: false }).compile(observationMs);
  for (const token of ["1", "010000", "2147483647"])
    expect(validate(token), token).toBe(true);
  for (const token of ["0", "2147483648", "0x10"])
    expect(validate(token), token).toBe(false);
});

it("runs the compiled public listener command through its default native CDP composition", async () => {
  const browser = await startRuntimeBrowser();
  onTestFinished(() => browser.close());
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      entrypoint,
      "inspect-web-event-listeners",
      browser.endpoint,
      "allowed-page",
      "#selected",
      "--json",
    ],
    { env: environment(), timeout: 20_000 },
  );
  const result = webEventListenersSchema.parse(
    parseEvidence(JSON.parse(stdout)).normalized_result,
  );
  expect(result.listeners[0]?.location).toMatchObject({
    script_id: "script-a",
    source_association: "script_id",
  });
  expect(result.selected_node.selector).toBe("#selected");
});

it("translates SIGINT after real CLI arming into awaited instrumentation cleanup and a nonzero CLI failure", async () => {
  const browser = await startRuntimeBrowser();
  onTestFinished(() => browser.close());
  const child = spawn(
    process.execPath,
    [
      entrypoint,
      "observe-web-execution",
      browser.endpoint,
      "allowed-page",
      "--observation-ms",
      "30000",
      "--json",
    ],
    { env: environment(), stdio: ["ignore", "pipe", "pipe"] },
  );
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  });
  let stderr = "";
  let stdout = "";
  let armed = false;
  const executionReady = executionReadyReader();
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
    if (!armed && executionReady(chunk)) {
      armed = true;
      child.kill("SIGINT");
    }
  });
  try {
    const [code, signal] = await once(child, "close");
    expect(armed, stderr).toBe(true);
    expect(code, stderr).not.toBe(0);
    expect(signal).toBeNull();
    const result: unknown = JSON.parse(stdout);
    expect(result).toMatchObject({
      code: "cancelled",
      category: "cancelled",
      details: { cleanup: "complete", operation: "observe_web_execution" },
    });
    expect(
      browser.commands.some(
        (command) => command.method === "Profiler.stopPreciseCoverage",
      ),
    ).toBe(true);
    expect(
      browser.commands.some(
        (command) => command.method === "Target.detachFromTarget",
      ),
    ).toBe(true);
  } finally {
    clearTimeout(timer);
  }
});

const cancellationSignals =
  process.platform === "win32"
    ? (["SIGINT"] as const)
    : (["SIGINT", "SIGTERM"] as const);

interface CliCancellationCommand {
  readonly command: string;
  readonly operation: string;
  readonly arguments: readonly string[];
}

const cancellationCommands: readonly CliCancellationCommand[] = [
  {
    command: "observe-web-execution",
    operation: "observe_web_execution",
    arguments: ["page-fixture", "--observation-ms", "30000"],
  },
  {
    command: "inspect-web-event-listeners",
    operation: "inspect_web_event_listeners",
    arguments: ["page-fixture", "body"],
  },
  {
    command: "list-browser-targets",
    operation: "list_browser_targets",
    arguments: [],
  },
  {
    command: "inspect-web-page",
    operation: "inspect_web_page",
    arguments: ["page-fixture"],
  },
  {
    command: "analyze-web-bundle",
    operation: "analyze_web_bundle",
    arguments: ["page-fixture"],
  },
  {
    command: "observe-web-session",
    operation: "observe_web_session",
    arguments: ["page-fixture"],
  },
  {
    command: "discover-webmcp-tools",
    operation: "discover_webmcp_tools",
    arguments: ["page-fixture"],
  },
  {
    command: "capture-web-screenshot",
    operation: "capture_web_screenshot",
    arguments: ["page-fixture"],
  },
  {
    command: "list-javascript-runtime-targets",
    operation: "list_javascript_runtime_targets",
    arguments: [],
  },
  {
    command: "observe-javascript-runtime",
    operation: "observe_javascript_runtime",
    arguments: ["target-fixture"],
  },
];

const cancellationCases = cancellationCommands.flatMap((command) =>
  cancellationSignals.map((signal) => ({
    ...command,
    signal,
    expectedExitCode: signal === "SIGINT" ? 130 : 143,
  })),
);

it.each(cancellationCases)(
  "$command preserves $signal status and awaited cleanup during CDP discovery",
  async ({ command, operation, arguments: args, signal, expectedExitCode }) => {
    const sockets = new Set<Socket>();
    const server = createServer(() => undefined);
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected a TCP loopback listener");
    const endpoint = `http://127.0.0.1:${String(address.port)}`;
    const contacted = once(server, "request");

    const child = spawn(
      process.execPath,
      [entrypoint, command, endpoint, ...args, "--json"],
      {
        env: environment(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const closed = once(child, "close");
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      let contactTimeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          contacted,
          new Promise<never>((_resolve, reject) => {
            contactTimeout = setTimeout(
              () => reject(new Error("CLI did not contact the CDP fixture")),
              5_000,
            );
          }),
        ]);
      } finally {
        if (contactTimeout !== undefined) clearTimeout(contactTimeout);
      }
      child.kill(signal);
      const [exitCode, terminationSignal] = await closed;
      expect(terminationSignal).toBeNull();
      expect(exitCode).toBe(expectedExitCode);
      expect(JSON.parse(stdout)).toMatchObject({
        code: "cancelled",
        category: "cancelled",
        details: { cleanup: "complete", operation },
      });
    } finally {
      clearTimeout(timeout);
      try {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        await closed;
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  },
);
