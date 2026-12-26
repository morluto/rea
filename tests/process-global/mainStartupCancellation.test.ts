import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { phaseArrival, phaseGate } from "../support/lifecycleHarness.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";
import type { BinarySession } from "../../src/application/binary/BinarySession.js";
import type { BinaryTarget } from "../../src/domain/binaryTargetTypes.js";
import { AnalysisCancelledError } from "../../src/domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../../src/domain/providerCleanupError.js";
import { err, ok } from "../../src/domain/result.js";
import { run } from "../../src/main.js";
import { registerProcessShutdown } from "../../src/main/processShutdown.js";
import { DrainingStdioTransport } from "../../src/main/DrainingStdioTransport.js";
import type { McpServe } from "../../src/main/types.js";
import { ownStdioStartupInput } from "../../src/main/StdioStartupInput.js";
import { MCP_SHUTDOWN_FAILED } from "../../src/main/messages.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";

const control = vi.hoisted(() => ({
  session: undefined as BinarySession | undefined,
}));
vi.mock("../../src/composition/binary.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/composition/binary.js")>();
  return {
    ...actual,
    createBinarySession: () => {
      const session = control.session;
      if (session === undefined)
        throw new Error("Missing startup session owner");
      return session;
    },
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  control.session = undefined;
});
const target: BinaryTarget = {
  path: "/fixture",
  sha256: "0".repeat(64),
  kind: "executable",
  format: "elf",
  architecture: "x86_64",
  availableArchitectures: ["x86_64"],
};
const sessionOwner = () => {
  const session = createTestBinarySession(() => {
    throw new Error("No real provider may start");
  });
  control.session = session;
  return session;
};

it.each([
  { trigger: "SIGINT", failedClose: false },
  { trigger: "SIGTERM", failedClose: false },
  { trigger: "EOF", failedClose: false },
  { trigger: "SIGINT", failedClose: true },
  { trigger: "CAPACITY", failedClose: true },
  { trigger: "READ_ERROR", failedClose: true },
] as const)(
  "owns initial open before $trigger (cleanup failure=$failedClose)",
  async ({ trigger, failedClose }) => {
    const session = sessionOwner();
    const input = new PassThrough();
    const signals = new EventEmitter();
    const initialOpen = phaseArrival<AbortSignal>();
    vi.spyOn(session, "open").mockImplementation(async (_path, options) => {
      const signal = options?.signal;
      if (signal === undefined)
        throw new Error("Initial open has no cancellation owner");
      initialOpen.arrive(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return {
        ok: false,
        error: new AnalysisCancelledError("open_binary", {
          cause: signal.reason,
        }),
        targetAtCompletion: null,
        providerIdAtCompletion: null,
        selection: { kind: "none" },
      };
    });
    let closeFails = failedClose;
    const close = vi.spyOn(session, "close").mockImplementation(async () =>
      closeFails
        ? err(
            new ProviderCleanupError("fixture", ["retained provider"], {
              reason: "close denied",
            }),
          )
        : ok(null),
    );
    const serve = vi.fn(() => ({ close: async () => {} }));
    const output: string[] = [];
    const pending = run({
      env: { HOPPER_TARGET_PATH: target.path, REA_LOG_LEVEL: "silent" },
      stdin: input,
      serve,
      loadOptionalProviders: async () => ({}),
      writeStderr: (text) => output.push(text),
      setExitCode: () => {},
      registerShutdown: (handler) =>
        registerProcessShutdown(handler, { signals }),
    });
    try {
      const signal = await initialOpen.reached(pending, "initial target open");
      expect(signals.listenerCount("SIGINT")).toBe(1);
      expect(signals.listenerCount("SIGTERM")).toBe(1);
      if (trigger === "EOF") input.end();
      else if (trigger === "CAPACITY")
        input.write(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1));
      else if (trigger === "READ_ERROR")
        input.emit("error", new Error("controlled stdin read failure"));
      else signals.emit(trigger);
      expect(await pending).toBe(failedClose ? 1 : 0);
      expect(signal.aborted).toBe(true);
      expect(serve).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledWith({ retainProviderDocuments: true });
      if (failedClose) {
        expect(output.join("")).toContain(MCP_SHUTDOWN_FAILED);
        if (trigger === "CAPACITY" || trigger === "READ_ERROR") {
          const primary =
            trigger === "CAPACITY"
              ? "MCP input exceeded"
              : "MCP stdin could not be read";
          expect(output.join("")).toContain(primary);
          expect(output.join("").indexOf(primary)).toBeLessThan(
            output.join("").indexOf(MCP_SHUTDOWN_FAILED),
          );
        }
        closeFails = false;
        signals.emit("SIGINT");
        await expect.poll(() => signals.listenerCount("SIGINT")).toBe(0);
      } else expect(output).toEqual([]);
      expect(signals.listenerCount("SIGTERM")).toBe(0);
    } finally {
      closeFails = false;
      signals.emit("SIGINT");
      input.destroy();
      await pending.catch(() => undefined);
    }
  },
);

it.each(["optional", "abrupt-close", "late-handle"] as const)(
  "closes resources settling after startup cancellation at %s",
  async (stage) => {
    const session = sessionOwner();
    vi.spyOn(session, "open").mockResolvedValue({ ok: true, value: target });
    const closeSession = vi.spyOn(session, "close").mockResolvedValue(ok(null));
    const input = new PassThrough();
    const signals = new EventEmitter();
    const startupStage = phaseGate();
    const closeHandle = vi.fn(async () => {});
    const serve = vi.fn(async () => {
      await startupStage.hold();
      return { close: closeHandle };
    });
    const pending = run({
      env: { HOPPER_TARGET_PATH: target.path, REA_LOG_LEVEL: "silent" },
      stdin: input,
      serve,
      loadOptionalProviders: async () => {
        if (stage !== "late-handle") {
          await startupStage.hold();
        }
        return {};
      },
      writeStderr: () => {},
      setExitCode: () => {},
      registerShutdown: (handler) =>
        registerProcessShutdown(handler, { signals }),
    });
    try {
      await startupStage.reached(pending, "startup stage");
      if (stage === "optional") {
        await new Promise<void>((resolve) => {
          input.once("end", resolve);
          input.end();
        });
      } else if (stage === "abrupt-close") {
        await new Promise<void>((resolve) => {
          input.once("close", resolve);
          input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
          input.destroy();
        });
      } else signals.emit("SIGTERM");
      expect(closeHandle).not.toHaveBeenCalled();
      expect(closeSession).not.toHaveBeenCalled();
      startupStage.release();
      expect(await pending).toBe(0);
      expect(serve).toHaveBeenCalledTimes(stage === "late-handle" ? 1 : 0);
      expect(closeHandle).toHaveBeenCalledTimes(
        stage === "late-handle" ? 1 : 0,
      );
      expect(closeSession).toHaveBeenCalledTimes(1);
      expect(closeSession).toHaveBeenCalledWith({
        retainProviderDocuments: true,
      });
      expect(signals.listenerCount("SIGINT")).toBe(0);
    } finally {
      signals.emit("SIGTERM");
      startupStage.release();
      input.destroy();
      await pending.catch(() => undefined);
    }
  },
);

it("answers buffered startup requests after stdin ends during optional loading", async () => {
  const session = sessionOwner();
  const sessionClosed = phaseArrival();
  vi.spyOn(session, "close").mockImplementation(async () => {
    sessionClosed.arrive();
    return ok(null);
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const signals = new EventEmitter();
  const startupStage = phaseGate();
  const replies: Buffer[] = [];
  output.on("data", (chunk: Buffer) => replies.push(chunk));
  let transport: DrainingStdioTransport | undefined;
  const serve = vi.fn<McpServe>((factory, { bufferedStdin, ...options }) => {
    transport = new DrainingStdioTransport(input, output, { bufferedStdin });
    return serveStdio(factory, { ...options, transport });
  });
  const pending = run({
    env: {
      REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
      REA_MCP_TOOL_FAMILIES: "session",
      REA_LOG_LEVEL: "silent",
    },
    stdin: input,
    serve,
    loadOptionalProviders: async () => {
      await startupStage.hold();
      return {};
    },
    writeStderr: () => {},
    setExitCode: () => {},
    registerShutdown: (handler) =>
      registerProcessShutdown(handler, { signals }),
  });
  try {
    await startupStage.reached(
      pending,
      "optional loading before stdio handoff",
    );
    await new Promise<void>((resolve) => {
      input.once("end", resolve);
      input.end(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "startup-eof", version: "1" },
            },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "ping" },
        ]
          .map((request) => JSON.stringify(request) + "\n")
          .join(""),
      );
    });
    startupStage.release();
    expect(await pending).toBe(0);
    expect(serve).toHaveBeenCalledTimes(1);
    await sessionClosed.reached(new Promise<never>(() => {}), "stdio drain");
    const messages = Buffer.concat(replies)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(messages).toEqual([
      expect.objectContaining({
        id: 1,
        result: expect.objectContaining({ serverInfo: expect.any(Object) }),
      }),
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
    await expect.poll(() => signals.listenerCount("SIGTERM")).toBe(0);
  } finally {
    startupStage.release();
    signals.emit("SIGTERM");
    await transport?.close();
    input.destroy();
    output.destroy();
    await pending.catch(() => undefined);
  }
});

it("hands exact startup bytes to the installed SDK framing owner", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const stopped = vi.fn();
  const owner = ownStdioStartupInput(input, stopped);
  const request = Buffer.from(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "é🚀", version: "1" },
      },
    }) + "\n",
  );
  const ping = Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  input.write(request.subarray(0, request.indexOf(Buffer.from("🚀")) + 1));
  input.write(request.subarray(request.indexOf(Buffer.from("🚀")) + 1));
  input.write(ping.subarray(0, 11));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const bufferedStdin = owner.handoff();
  expect(
    Buffer.concat(bufferedStdin).equals(
      Buffer.concat([request, ping.subarray(0, 11)]),
    ),
  ).toBe(true);
  const messages: unknown[] = [];
  const transport = new DrainingStdioTransport(input, output, {
    bufferedStdin,
  });
  transport.onmessage = (message) => messages.push(message);
  try {
    await transport.start();
    input.write(ping.subarray(11));
    await expect.poll(() => messages.length).toBe(2);
    expect(messages[0]).toMatchObject({
      params: { clientInfo: { name: "é🚀" } },
    });
    expect(messages[1]).toMatchObject({ id: 2, method: "ping" });
    expect(stopped).not.toHaveBeenCalled();
  } finally {
    owner.close();
    await transport.close();
    input.destroy();
    output.destroy();
  }
});

it("bounds raw startup retention by the installed SDK stdio capacity", async () => {
  const input = new PassThrough();
  const stopped = vi.fn();
  const owner = ownStdioStartupInput(input, stopped);
  try {
    input.write(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1));
    await expect.poll(() => stopped.mock.calls.length).toBe(1);
    expect(stopped).toHaveBeenCalledWith(
      expect.objectContaining({
        _tag: "AnalysisResourceConstraintError",
        resource: "transport",
        retryable: false,
        fixedAllowance: expect.objectContaining({
          name: "The MCP startup stdio buffer capacity",
          kind: "capture",
          limit: STDIO_DEFAULT_MAX_BUFFER_SIZE,
          unit: "bytes",
        }),
      }),
    );
  } finally {
    owner.close();
    input.destroy();
  }
});
