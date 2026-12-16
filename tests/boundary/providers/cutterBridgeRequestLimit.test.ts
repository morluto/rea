import { bridgeMaxRequestBytesRecovery } from "../../../src/config/bridgeMaxRequestBytes.js";
import { createServer } from "node:net";
import { chmod, readFile, writeFile } from "node:fs/promises";

import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

import { CutterBridgeClient } from "../../../src/cutter/CutterBridgeClient.js";
import { runWithAnalysisOperationSnapshot } from "../../../src/domain/analysisOperationSnapshot.js";
import { CutterBridgeService } from "../../../src/cutter/CutterBridgeService.js";
import { cutterDiscoveryLimitations } from "../../../src/domain/cutterDiscovery.js";
import { ConfigurationError } from "../../../src/domain/configurationErrors.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import {
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import {
  authenticatedServer,
  writeDescriptor,
  listenCutterServer,
} from "../../fixtures/cutterBridgeProtocol.js";

const SESSION = "00000000-0000-4000-8000-000000000001";
const TOKEN = "bridge-token-0123456789abcdef";

const privateDirectory = async (): Promise<string> => {
  const directory = await createTestTempDirectory("rea-cutter-request-limit-");
  await chmod(directory, 0o700);
  return directory;
};

const listen = async (
  server: ReturnType<typeof createServer>,
): Promise<number> => {
  const port = await listenCutterServer(server);
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return port;
};

const clientFor = (
  directory: string,
  requestCeiling: string,
  replyCeiling?: string,
): CutterBridgeClient => {
  const client = new CutterBridgeClient({
    REA_CUTTER_BRIDGE_DIR: directory,
    REA_BRIDGE_MAX_REQUEST_BYTES: requestCeiling,
    REA_BRIDGE_MAX_REPLY_BYTES: replyCeiling,
  });
  onTestFinished(() => client.close());
  return client;
};

it("preserves pre-aborted cancellation before admitting a malformed bridge limit", async () => {
  const client = new CutterBridgeClient({
    REA_BRIDGE_MAX_REQUEST_BYTES: "invalid",
    REA_BRIDGE_MAX_REPLY_BYTES: "invalid",
  });
  const reason = new Error("stop before discovery");
  const signal = AbortSignal.abort(reason);
  for (const operation of [
    () => client.listSessions({ signal }),
    () =>
      client.execute({
        sessionId: SESSION,
        expectedGeneration: 0,
        command: "ij",
        json: false,
        signal,
      }),
  ]) {
    await expect(operation()).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AnalysisCancelledError);
      expect(error).toHaveProperty("cause", reason);
      return true;
    });
  }
  await client.close();
});

it("aligns a runtime bridge ceiling with the Cutter peer before sending", async () => {
  const directory = await privateDirectory();
  const server = authenticatedServer(TOKEN, SESSION, () => undefined);
  const port = await listen(server);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 8192,
  });
  const client = clientFor(directory, "8192");
  await expect(
    runWithAnalysisOperationSnapshot(
      {
        revision: 1,
        overrides: { "bridge.max_request_bytes": 16_777_216 },
      },
      () => client.listSessions(),
    ),
  ).rejects.toSatisfy((error: unknown) => {
    expect(error).toBeInstanceOf(ConfigurationError);
    if (!(error instanceof ConfigurationError)) return false;
    expect(error.diagnostics?.reported_limits).toMatchObject({
      bridge_max_request_bytes: 8192,
      client_max_request_bytes: 16_777_216,
    });
    expect(error.limit).toBeUndefined();
    expect(error.diagnostics?.request_sent).toBe(false);
    const projected = projectAnalysisError(error);
    expect(projected.details).not.toHaveProperty("refusal");
    expect(projected.remediation.action).toContain("update_analysis_settings");
    expect(projected.remediation.action).toContain("restart");
    return true;
  });
});

it("retains the runtime limit when an authenticated status response is oversized", async () => {
  const directory = await privateDirectory();
  const server = authenticatedServer(
    TOKEN,
    SESSION,
    (_request, respond) =>
      respond({
        ok: true,
        session_id: SESSION,
        padding: "x".repeat(1_048_576),
      }),
    true,
  );
  const port = await listen(server);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 8192,
  });
  const client = clientFor(directory, "8192", "2097152");
  await expect(client.listSessions()).resolves.toMatchObject({
    sessions: [{ session_id: SESSION }],
  });
  await expect(
    runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "bridge.max_reply_bytes": 1_048_576 } },
      () => client.listSessions(),
    ),
  ).rejects.toSatisfy((error: unknown) => {
    expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
    if (!(error instanceof AnalysisResourceConstraintError)) return false;
    expect(error.operation).toBe("list_cutter_sessions");
    expect(error.requestSent).toBe(true);
    expect(error.limit).toMatchObject({
      setting: "bridge.max_reply_bytes",
      effective_value: 1_048_576,
      source: "runtime",
    });
    return true;
  });
});

it("binds the reply frame to its own ceiling, not the request ceiling", async () => {
  const directory = await privateDirectory();
  const server = authenticatedServer(
    TOKEN,
    SESSION,
    (_request, respond) =>
      respond({ ok: true, padding: "x".repeat(1_048_576) }),
    true,
  );
  const port = await listen(server);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 2_097_152,
  });
  const client = clientFor(directory, "2097152");
  await expect(
    runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "bridge.max_reply_bytes": 1_048_576 } },
      () => client.listSessions(),
    ),
  ).rejects.toSatisfy((error: unknown) => {
    expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
    if (!(error instanceof AnalysisResourceConstraintError)) return false;
    expect(error.operation).toBe("list_cutter_sessions");
    expect(error.requestSent).toBe(true);
    expect(error.limit).toMatchObject({
      setting: "bridge.max_reply_bytes",
      effective_value: 1_048_576,
      source: "runtime",
    });
    return true;
  });
});

it("refuses a malformed launch reply ceiling before discovering a session", async () => {
  const directory = await privateDirectory();
  const client = new CutterBridgeClient({
    REA_CUTTER_BRIDGE_DIR: directory,
    REA_BRIDGE_MAX_REPLY_BYTES: "1024",
  });
  onTestFinished(() => client.close());

  await expect(client.listSessions()).rejects.toBeInstanceOf(
    ConfigurationError,
  );
  await expect(
    client.execute({
      sessionId: SESSION,
      expectedGeneration: 0,
      command: "ij",
      json: false,
    }),
  ).rejects.toBeInstanceOf(ConfigurationError);

  await runWithAnalysisOperationSnapshot(
    { revision: 1, overrides: { "bridge.max_reply_bytes": 1_048_576 } },
    async () => {
      await expect(client.listSessions()).resolves.toMatchObject({
        sessions: [],
      });
    },
  );
});

it("rejects a bridge ceiling below the floor when the call has no override", async () => {
  const client = new CutterBridgeClient({
    REA_BRIDGE_MAX_REQUEST_BYTES: "7463",
  });
  await expect(client.listSessions()).rejects.toBeInstanceOf(
    ConfigurationError,
  );
});

it("uses a runtime bridge ceiling when the launch value is below the floor", async () => {
  const client = new CutterBridgeClient({
    REA_BRIDGE_MAX_REQUEST_BYTES: "7463",
  });
  await runWithAnalysisOperationSnapshot(
    { revision: 1, overrides: { "bridge.max_request_bytes": 8192 } },
    async () => {
      await expect(client.listSessions()).resolves.toMatchObject({
        sessions: [],
      });
    },
  );
});

it.each([false, true])(
  "admits descriptor path bytes only when valid UTF-8 (malformed=%s)",
  async (malformed) => {
    const directory = await privateDirectory();
    const currentFile = "/selected/\uFFFD";
    let connections = 0;
    const server = authenticatedServer(
      TOKEN,
      SESSION,
      (request, respond) => {
        respond({ ok: true, session_id: request.session_id });
      },
      true,
    );
    server.on("connection", () => {
      connections += 1;
    });
    const port = await listen(server);
    await writeDescriptor(directory, SESSION, port, TOKEN, {
      currentFile,
      maxRequestBytes: 8192,
    });
    const path = join(directory, `cutter-${process.pid}-${SESSION}.json`);
    if (malformed) {
      const bytes = await readFile(path);
      const marker = Buffer.from("\uFFFD");
      const offset = bytes.indexOf(marker);
      if (offset < 0) throw new Error("Missing literal UTF-8 fixture value");
      await writeFile(
        path,
        Buffer.concat([
          bytes.subarray(0, offset),
          Buffer.from([0xff]),
          bytes.subarray(offset + marker.length),
        ]),
      );
    }
    const client = clientFor(directory, "8192");
    const result = await client.listSessions();
    expect(result.discovery_status).toBe(
      malformed ? "no_live_bridge_found" : "sessions_found",
    );
    expect(result.sessions).toHaveLength(malformed ? 0 : 1);
    if (!malformed) expect(result.sessions[0]?.current_file).toBe(currentFile);
    expect(connections).toBe(malformed ? 0 : 1);
  },
);

const closedPort = async (): Promise<number> => {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
};

const ceilingMismatch = (error: unknown): boolean => {
  expect(error).toBeInstanceOf(ConfigurationError);
  if (!(error instanceof ConfigurationError)) return false;
  expect(error.diagnostics?.operation).toBe("list_cutter_sessions");
  expect(error.diagnostics?.reported_limits).toMatchObject({
    bridge_max_request_bytes: 16_777_216,
    client_max_request_bytes: 8192,
  });
  expect(error.diagnostics?.request_sent).toBe(false);
  const projected = projectAnalysisError(error);
  expect(projected.details).not.toHaveProperty("limit");
  expect(projected.details).not.toHaveProperty("refusal");
  expect(projected.remediation.action).toContain("update_analysis_settings");
  expect(projected.remediation.action).toContain("restart");
  return true;
};

it("ignores a stale Cutter descriptor whose advertised ceiling differs", async () => {
  const directory = await privateDirectory();
  await writeDescriptor(directory, SESSION, await closedPort(), TOKEN);
  const client = clientFor(directory, "8192");
  await expect(client.listSessions()).resolves.toMatchObject({
    sessions: [],
    discovery_status: "no_live_bridge_found",
  });
});

it("returns the matching session when the other ceiling descriptor is stale", async () => {
  const directory = await privateDirectory();
  const server = authenticatedServer(TOKEN, SESSION, () => undefined);
  const port = await listen(server);
  const other = "00000000-0000-4000-8000-000000000002";
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 8192,
  });
  await writeDescriptor(directory, other, await closedPort(), TOKEN);
  const client = clientFor(directory, "8192");
  const limitations = cutterDiscoveryLimitations("sessions_found", {
    unreadable: 0,
    unanswered: 1,
  });
  expect(limitations).not.toEqual([]);
  await expect(client.listSessions()).resolves.toMatchObject({
    discovery_status: "sessions_found",
    sessions: [{ session_id: SESSION }],
    limitations,
  });
});

it("fails discovery when a live authenticated session has a different ceiling", async () => {
  const directory = await privateDirectory();
  const server = authenticatedServer(TOKEN, SESSION, () => undefined);
  const port = await listen(server);
  const other = "00000000-0000-4000-8000-000000000002";
  const requests: string[] = [];
  let connections = 0;
  const mismatched = authenticatedServer(
    TOKEN,
    other,
    (request) => {
      requests.push(String(request.kind));
    },
    true,
  );
  mismatched.on("connection", () => {
    connections += 1;
  });
  const mismatchedPort = await listen(mismatched);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 8192,
  });
  await writeDescriptor(directory, other, mismatchedPort, TOKEN);
  const client = clientFor(directory, "8192");
  await expect(client.listSessions()).rejects.toSatisfy(ceilingMismatch);
  expect(connections).toBe(1);
  expect(requests).toEqual([]);
});

it("does not treat an unauthenticated listener as a Cutter ceiling mismatch", async () => {
  const directory = await privateDirectory();
  const server = authenticatedServer(TOKEN, SESSION, () => undefined);
  const port = await listen(server);
  const other = "00000000-0000-4000-8000-000000000002";
  const stranger = createServer((socket) => {
    socket.write(
      `${JSON.stringify({
        session_id: other,
        nonce: "ab".repeat(32),
        proof: "00".repeat(32),
      })}\n`,
    );
    socket.destroy();
  });
  const strangerPort = await listen(stranger);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 8192,
  });
  await writeDescriptor(directory, other, strangerPort, TOKEN);
  const client = clientFor(directory, "8192");
  await expect(client.listSessions()).resolves.toMatchObject({
    discovery_status: "sessions_found",
    sessions: [{ session_id: SESSION }],
  });
});

it("reports a Cutter ceiling mismatch before opening a command socket", async () => {
  const directory = await privateDirectory();
  await writeDescriptor(directory, SESSION, 1, TOKEN);
  const client = clientFor(directory, "33554432");
  await expect(
    client.execute({
      sessionId: SESSION,
      expectedGeneration: 0,
      command: "ij",
      json: false,
    }),
  ).rejects.toSatisfy((error: unknown) => {
    expect(error).toBeInstanceOf(ConfigurationError);
    if (!(error instanceof ConfigurationError)) return false;
    expect(error.diagnostics?.reported_limits).toMatchObject({
      bridge_max_request_bytes: 16777216,
      client_max_request_bytes: 33554432,
    });
    expect(error.remediationAction).toContain(
      bridgeMaxRequestBytesRecovery(
        { maximumBytes: 33554432, source: "setting" },
        "Cutter",
      ),
    );
    return true;
  });
});

it("lowers the Cutter command ceiling for both the refusal and a live command", async () => {
  const directory = await privateDirectory();
  let connections = 0;
  const server = authenticatedServer(TOKEN, SESSION, (request, respond) => {
    respond({
      ok: true,
      session_id: SESSION,
      output: request.command,
      execution_state: "complete",
      document_generation: 0,
      identity_status: "partial",
    });
  });
  server.on("connection", () => {
    connections += 1;
  });
  const port = await listen(server);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 8192,
  });
  const client = clientFor(directory, "8192");
  await expect(
    client.execute({
      sessionId: SESSION,
      expectedGeneration: 0,
      command: "c".repeat(8000),
      json: false,
    }),
  ).rejects.toSatisfy((error: unknown) => {
    expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
    if (!(error instanceof AnalysisResourceConstraintError)) return false;
    expect(error.reportedLimits).toMatchObject({ max_request_bytes: 8192 });
    expect(projectAnalysisError(error).details).toMatchObject({
      limit: { setting: "bridge.max_request_bytes", effective_value: 8192 },
      refusal: { kind: "adjustable_budget" },
    });
    expect(projectAnalysisError(error).remediation.action).toContain(
      "update_analysis_settings",
    );
    return true;
  });
  expect(connections).toBe(0);
  await expect(
    client.execute({
      sessionId: SESSION,
      expectedGeneration: 0,
      command: "ij",
      json: false,
    }),
  ).resolves.toMatchObject({
    output: "ij",
    executionState: "complete",
  });
});

const responseEnvelopeBytes = (output: string): number => {
  const response = JSON.stringify({
    ok: true,
    output,
    execution_state: "complete",
    document_generation: 0,
    identity_status: "partial",
  });
  return Buffer.byteLength(JSON.stringify({ response, proof: "0".repeat(64) }));
};

const outputForEnvelope = (target: number): string => {
  const count = target - responseEnvelopeBytes("");
  if (responseEnvelopeBytes("A".repeat(count)) !== target)
    throw new Error(`expected an exact ${String(target)}-byte response frame`);
  return "A".repeat(count);
};

it("refuses an escaped Cutter command before serializing it", async () => {
  const directory = await privateDirectory();
  let connections = 0;
  const server = authenticatedServer(TOKEN, SESSION, (_request, respond) => {
    respond({
      ok: true,
      output: null,
      execution_state: "complete",
      document_generation: 0,
      identity_status: "partial",
    });
  });
  server.on("connection", () => {
    connections += 1;
  });
  const port = await listen(server);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 8192,
  });
  const client = clientFor(directory, "8192");
  const command = "\u0001".repeat(2000);
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    await expect(
      client.execute({
        sessionId: SESSION,
        expectedGeneration: 0,
        command,
        json: false,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AnalysisResourceConstraintError);
      if (!(error instanceof AnalysisResourceConstraintError)) return false;
      expect(error).toMatchObject({
        resource: "transport",
        reportedLimits: { max_request_bytes: 8192 },
        requestSent: false,
      });
      return true;
    });
    expect(connections).toBe(0);
    expect(
      stringify.mock.calls.some((call) => {
        const value: unknown = call[0];
        return (
          typeof value === "object" &&
          value !== null &&
          "command" in value &&
          value.command === command
        );
      }),
    ).toBe(false);
  } finally {
    stringify.mockRestore();
  }
});

it("accepts the frame ceiling and reports omitted output for one byte over", async () => {
  const directory = await privateDirectory();
  const ceiling = 1_048_576;
  const output = outputForEnvelope(ceiling);
  const server = authenticatedServer(TOKEN, SESSION, (request, respond) => {
    if (request.kind === "ack") {
      respond({ ok: true, acknowledged: true });
      return;
    }
    const command = request.command;
    const body = {
      ok: true,
      output: command === "over" ? `${output}A` : output,
      execution_state: "complete",
      document_generation: 0,
      identity_status: "partial",
    };
    if (command === "split") respond(body, { chunkBytes: ceiling });
    else respond(body);
  });
  const port = await listen(server);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: 8192,
  });
  const client = clientFor(directory, "8192", String(ceiling));
  await expect(
    client.execute({
      sessionId: SESSION,
      expectedGeneration: 0,
      command: "exact",
      json: false,
    }),
  ).resolves.toMatchObject({
    output,
    executionState: "complete",
  });
  await expect(
    client.execute({
      sessionId: SESSION,
      expectedGeneration: 0,
      command: "split",
      json: false,
    }),
  ).resolves.toMatchObject({
    output,
    executionState: "complete",
  });
  const oversize = await new CutterBridgeService(client).execute({
    session_id: SESSION,
    expected_generation: 0,
    command: "over",
    json: false,
  });
  expect(oversize).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisOutputError",
      limit: {
        setting: "bridge.max_reply_bytes",
        effective_value: ceiling,
      },
      partialObservation: {
        normalized_result: {
          execution_state: "unknown",
          error: "transport-response-missing",
          output_truncated: true,
          message: expect.stringMatching(
            /1048576-byte reply limit.*bridge\.max_reply_bytes.*may have completed/s,
          ),
        },
      },
    },
  });
  if (oversize.ok) throw new Error("Oversize response was accepted");
  expect(projectAnalysisError(oversize.error).details).toMatchObject({
    limit: { setting: "bridge.max_reply_bytes", effective_value: ceiling },
  });
});

it("sends a Cutter command above 16 MiB when both sides raise the ceiling", async () => {
  const directory = await privateDirectory();
  const ceiling = 17 * 1024 * 1024;
  const command = "h".repeat(16 * 1024 * 1024);
  const server = authenticatedServer(TOKEN, SESSION, (request, respond) => {
    respond({
      ok: true,
      session_id: SESSION,
      output: typeof request.command === "string" ? request.command.length : 0,
      execution_state: "complete",
      document_generation: 0,
      identity_status: "partial",
    });
  });
  const port = await listen(server);
  await writeDescriptor(directory, SESSION, port, TOKEN, {
    maxRequestBytes: ceiling,
  });
  const raised = clientFor(directory, String(ceiling));
  await expect(
    raised.execute({
      sessionId: SESSION,
      expectedGeneration: 0,
      command,
      json: false,
    }),
  ).resolves.toMatchObject({
    output: command.length,
    executionState: "complete",
  });

  const directoryForDefault = await privateDirectory();
  await writeDescriptor(directoryForDefault, SESSION, port, TOKEN, {
    maxRequestBytes: ceiling,
  });
  const defaults = new CutterBridgeClient({
    REA_CUTTER_BRIDGE_DIR: directoryForDefault,
  });
  onTestFinished(() => defaults.close());
  await expect(
    defaults.execute({
      sessionId: SESSION,
      expectedGeneration: 0,
      command: "ij",
      json: false,
    }),
  ).rejects.toBeInstanceOf(ConfigurationError);
});
