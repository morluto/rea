import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { z } from "zod";

import { closeVerifierResources } from "../../../scripts/lib/verifier-cleanup.mjs";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  cancelledBy,
} from "../../../src/domain/analysisErrorCore.js";
import { err, ok, type Result } from "../../../src/domain/result.js";
import { Radare2SessionManager } from "../../../src/radare2/Radare2SessionManager.js";
import type { Radare2SessionToolOptions } from "../../../src/server/debuggerToolBindings.js";
import {
  runOwnedCleanupWithExternalMutationAdmission,
  runWithExternalMutationAdmission,
  type ExternalMutationAdmission,
} from "../../../src/server/externalMutationAdmission.js";
import { radare2McpServer } from "../../fixtures/debuggerMcp.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";

const sessionId = "00000000-4000-4000-8000-000000000001";

const fakeRadare2Provider = `#!/usr/bin/env node
process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    let command = "";
    try {
      command = JSON.parse(line).cmd ?? "";
    } catch {
      continue;
    }
    process.stdout.write(
      JSON.stringify({ res: command + ":ok", error: false, value: 0, code: 0 }) +
        "\\0",
    );
  }
});
`;

it.skipIf(process.platform === "win32")(
  "starts, commands, and closes a Radare2 session through MCP",
  async () => {
    const directory = await createTestTempDirectory("rea-r2-session-mcp-");
    const provider = join(directory, "fake-radare2.mjs");
    await writeFile(provider, fakeRadare2Provider);
    await chmod(provider, 0o700);
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const manager = new Radare2SessionManager({
      ...process.env,
      REA_R2_COMMAND: provider,
    });
    const server = radare2McpServer("radare2-session", manager);
    const client = new Client(
      { name: "radare2-session", version: "1" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const started = await client.callTool({
        name: "start_radare2_session",
        arguments: { path: artifact },
      });
      expect(started.isError, JSON.stringify(started)).not.toBe(true);
      const startedId = z
        .object({ session_id: z.string().uuid() })
        .parse(started.structuredContent).session_id;

      const command = await client.callTool({
        name: "radare2_command",
        arguments: { session_id: startedId, command: "ij" },
      });
      expect(command.isError).not.toBe(true);
      expect(JSON.stringify(command.structuredContent)).toContain("ij:ok");

      const status = await client.callTool({
        name: "radare2_session_status",
        arguments: { session_id: startedId },
      });
      expect(status.isError).not.toBe(true);
      expect(status.structuredContent).toMatchObject({ state: "ready" });

      const closed = await client.callTool({
        name: "close_radare2_session",
        arguments: { session_id: startedId },
      });
      expect(closed.isError).not.toBe(true);
      expect(closed.structuredContent).toEqual({ closed: true });
    } finally {
      await closeVerifierResources([
        () => client.close(),
        () => server.close(),
        async () => {
          await manager.closeAll();
        },
      ]);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "returns each completed initial command as an observation on a successful start",
  async () => {
    const directory = await createTestTempDirectory("rea-r2-initial-mcp-");
    const provider = join(directory, "fake-radare2.mjs");
    await writeFile(provider, fakeRadare2Provider);
    await chmod(provider, 0o700);
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const manager = new Radare2SessionManager({
      ...process.env,
      REA_R2_COMMAND: provider,
    });
    const server = radare2McpServer("radare2-initial", manager);
    const client = new Client(
      { name: "radare2-initial", version: "1" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const started = await client.callTool({
        name: "start_radare2_session",
        arguments: {
          path: artifact,
          initial_commands: ["ij", "e scr.color=0"],
        },
      });
      expect(started.isError, JSON.stringify(started)).not.toBe(true);
      const parsed = z
        .object({
          session_id: z.string().uuid(),
          initial_commands: z.array(
            z.object({
              argument: z.string().min(1),
              observation: z.object({
                evidence_id: z.string().min(1),
                operation: z.string().min(1),
                normalized_result: z.unknown(),
              }),
            }),
          ),
        })
        .parse(started.structuredContent);
      expect(parsed.initial_commands.map(({ argument }) => argument)).toEqual([
        "initial_commands[0]",
        "initial_commands[1]",
      ]);
      expect(
        parsed.initial_commands.map(({ observation }) => observation.operation),
      ).toEqual(["start_radare2_session", "start_radare2_session"]);
      const closed = await client.callTool({
        name: "close_radare2_session",
        arguments: { session_id: parsed.session_id },
      });
      expect(closed.isError).not.toBe(true);
    } finally {
      await closeVerifierResources([
        () => client.close(),
        () => server.close(),
        async () => {
          await manager.closeAll();
        },
      ]);
    }
  },
);

it("closes a started session that a cancelling admission never delivers", async () => {
  const released: string[] = [];
  let startedCount = 0;
  const closeSession = async (closedSessionId: string) => {
    released.push(closedSessionId);
    return ok({ closed: true as const });
  };
  const manager = {
    start: async () => {
      startedCount += 1;
      if (startedCount === 2) expect(released).toEqual(["session-1"]);
      return ok({ session_id: `session-${startedCount}` });
    },
    execute: async () =>
      err(
        new AnalysisCapabilityUnavailableError(
          "radare2",
          "radare2_command",
          "unused",
        ),
      ),
    status: () => undefined,
    close: closeSession,
    retryCleanupFailures: async () => {
      return ok(null);
    },
  } satisfies Radare2SessionToolOptions["manager"];
  const admission: ExternalMutationAdmission = {
    withAdmittedExternalMutation: async <Value>(
      _path: string | undefined,
      _signal: AbortSignal | undefined,
      operation: () => Promise<Result<Value, AnalysisError>>,
      completionFailure: (
        value: Result<Value, AnalysisError>,
        error: AnalysisError,
      ) => AnalysisError | Promise<AnalysisError>,
      _operationName?: string,
      _cleanupRecovery?: (
        failure: AnalysisError | undefined,
      ) => Promise<Result<null, AnalysisError>>,
    ) => {
      await _cleanupRecovery?.(undefined);
      const value = await operation();
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      controller.abort(reason);
      const failure = (await completionFailure(
        value,
        cancelledBy("start_radare2_session", controller.signal),
      )) as AnalysisError & { diagnostics?: Record<string, string> };
      return err(failure);
    },
  };
  const server = radare2McpServer(
    "radare2-start-cancellation",
    manager,
    admission,
  );
  const client = new Client(
    { name: "radare2-start-cancellation", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const started = await client.callTool({
      name: "start_radare2_session",
      arguments: { path: "/tmp/fixture.bin" },
    });
    expect(started.isError).toBe(true);
    expect(released).toEqual(["session-1"]);
    const delivered = JSON.stringify(started.content);
    expect(delivered).toContain('\\"category\\":\\"cancelled\\"');

    const retried = await client.callTool({
      name: "start_radare2_session",
      arguments: { path: "/tmp/fixture.bin" },
    });
    expect(retried.isError).toBe(true);
    expect(startedCount).toBe(2);
    expect(released).toEqual(["session-1", "session-2"]);
  } finally {
    await closeVerifierResources([() => client.close(), () => server.close()]);
  }
});

it("reports a cancelled start whose retained close failed as cleanup_incomplete", async () => {
  const closeCalls: string[] = [];
  const manager = {
    start: async () => ok({ session_id: "session-1" }),
    execute: async () =>
      err(
        new AnalysisCapabilityUnavailableError(
          "radare2",
          "radare2_command",
          "unused",
        ),
      ),
    status: () => undefined,
    close: async (closedSessionId: string) => {
      closeCalls.push(closedSessionId);
      return err(
        new AnalysisOutputError(
          "close_radare2_session",
          "A staged Radare2 session directory could not be removed.",
          {
            cleanup: {
              reason: "The staged directory stays tracked for cleanup retries.",
              resources: ["rea-r2-target-x"],
            },
          },
        ),
      );
    },
    retryCleanupFailures: async () => ok(null),
  } satisfies Radare2SessionToolOptions["manager"];
  const admission: ExternalMutationAdmission = {
    withAdmittedExternalMutation: async <Value>(
      _path: string | undefined,
      _signal: AbortSignal | undefined,
      operation: () => Promise<Result<Value, AnalysisError>>,
      completionFailure: (
        value: Result<Value, AnalysisError>,
        error: AnalysisError,
      ) => AnalysisError | Promise<AnalysisError>,
      _operationName?: string,
      _cleanupRecovery?: (
        failure: AnalysisError | undefined,
      ) => Promise<Result<null, AnalysisError>>,
    ) => {
      await _cleanupRecovery?.(undefined);
      const value = await operation();
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      controller.abort(reason);
      const failure = (await completionFailure(
        value,
        cancelledBy("start_radare2_session", controller.signal),
      )) as AnalysisError & { diagnostics?: Record<string, string> };
      return err(failure);
    },
  };
  const server = radare2McpServer(
    "radare2-start-close-failure",
    manager,
    admission,
  );
  const client = new Client(
    { name: "radare2-start-close-failure", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const started = await client.callTool({
      name: "start_radare2_session",
      arguments: { path: "/tmp/fixture.bin" },
    });
    expect(started.isError).toBe(true);
    expect(closeCalls).toEqual(["session-1"]);
    const delivered = JSON.stringify(started.content);
    expect(delivered).toContain('\\"code\\":\\"cleanup_incomplete\\"');
  } finally {
    await closeVerifierResources([() => client.close(), () => server.close()]);
  }
});

it("retries a cancelled start's bound close failure by its session id", async () => {
  const closeCalls: string[] = [];
  let closeOutcome: Result<{ readonly closed: true }, AnalysisError> = err(
    new AnalysisOutputError(
      "close_radare2_session",
      "A staged Radare2 session directory could not be removed.",
      {
        cleanup: {
          reason: "The staged directory stays tracked for cleanup retries.",
          resources: ["session-1", "rea-r2-target-x"],
        },
      },
    ),
  );
  const manager = {
    close: async (closedId: string) => {
      closeCalls.push(closedId);
      return closeOutcome;
    },
  };
  let stored: AnalysisError | undefined;
  const admission: ExternalMutationAdmission = {
    withAdmittedExternalMutation: async <Value>(
      _path: string | undefined,
      signal: AbortSignal | undefined,
      operation: () => Promise<Result<Value, AnalysisError>>,
      completionFailure: (
        value: Result<Value, AnalysisError>,
        error: AnalysisError,
      ) => AnalysisError | Promise<AnalysisError>,
      _operationName?: string,
      cleanupRecovery?: (
        failure: AnalysisError | undefined,
      ) => Promise<Result<null, AnalysisError>>,
    ) => {
      const recovered = await cleanupRecovery?.(stored);
      if (recovered !== undefined && !recovered.ok) return err(recovered.error);
      const value = await operation();
      if (stored === undefined) {
        const controller = new AbortController();
        controller.abort(new Error("caller stopped"));
        const failure = await completionFailure(
          value,
          cancelledBy("start_radare2_session", controller.signal),
        );
        stored = failure;
        return err(failure);
      }
      return ok(value);
    },
  };
  const cancelledStart = await runWithExternalMutationAdmission(
    admission,
    "start_radare2_session",
    undefined,
    async () => ok({ retained: { session_id: "session-1" } }),
    undefined,
    undefined,
    (value) => value.retained,
    async (retained) => {
      const closed = await manager.close(retained.session_id ?? "");
      return closed.ok ? undefined : closed.error;
    },
  );
  expect(cancelledStart.ok).toBe(false);
  expect(closeCalls).toEqual(["session-1"]);
  if (cancelledStart.ok) return;
  stored = cancelledStart.error;
  expect(stored.cleanupResources).toEqual(["session-1", "rea-r2-target-x"]);
  closeOutcome = ok({ closed: true as const });
  const retried = await runOwnedCleanupWithExternalMutationAdmission(
    admission,
    "close_radare2_session",
    undefined,
    "session-1",
    () => manager.close("session-1"),
  );
  expect(retried.ok).toBe(true);
  expect(closeCalls).toEqual(["session-1", "session-1"]);
});
