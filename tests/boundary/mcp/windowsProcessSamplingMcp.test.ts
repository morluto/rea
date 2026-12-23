import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";

import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { windowsProcessSamplingResultSchema } from "../../../src/domain/native/windowsProcessSampling.js";
import { NativeWindowsProvider } from "../../../src/native/NativeWindowsProvider.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("serves sample_windows_process over MCP with validated PE Evidence and clean close", async () => {
  const dir = await createTestTempDirectory("rea-win-proc-sample-mcp-");
  const exePath = join(dir, "sample-target.exe");
  await writeFile(exePath, pe(0x8664));

  const provider = new NativeWindowsProvider(
    {},
    "win32",
    undefined,
    undefined,
    async (req) => ({
      ok: true,
      result: {
        pid: req.pid,
        executable: req.executable,
        launch_time: 1700000500.0,
        mapped_nt_path: "\\Device\\HarddiskVolume3\\sample-target.exe",
        windows_directory: "C:\\Windows",
        memory: {
          private_usage_bytes: 12_000_000,
          working_set_bytes: 18_000_000,
          peak_working_set_bytes: 20_000_000,
          pagefile_usage_bytes: 12_000_000,
          page_fault_count: 500,
        },
        cpu: { kernel_time_ms: 10, user_time_ms: 25 },
        handle_count: 42,
        gdi_object_count: 5,
        user_object_count: 3,
        total_threads: 4,
        threads_truncated: false,
        threads: [
          {
            tid: 1001,
            creation_time: 1700000500.0,
            kernel_time_ms: 10,
            user_time_ms: 25,
            name: "Main",
          },
        ],
        modules_available: true,
        total_modules: 2,
        modules_truncated: false,
        modules: [
          {
            path: String(req.executable),
            base_address: "0x140000000",
            size_bytes: 65536,
          },
          {
            path: "C:\\Windows\\System32\\ntdll.dll",
            base_address: "0x7ff900000000",
            size_bytes: 2097152,
          },
        ],
        truncated: false,
        gaps: [],
      },
    }),
  );

  const session = createTestBinarySession(provider);
  const server = createServer({ kind: "session", session });
  const client = new Client(
    { name: "windows-process-sampling-mcp", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    try {
      await client.close();
    } finally {
      try {
        await server.close();
      } finally {
        await session.close();
      }
    }
  });
  await Promise.all([server.connect(st), client.connect(ct)]);

  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path: exePath },
  });
  expect(opened.isError).not.toBe(true);

  const sampled = await client.callTool({
    name: "sample_windows_process",
    arguments: { pid: 5555, duration_ms: 0 },
  });
  expect(sampled.isError).not.toBe(true);
  const evidence = parseEvidence(sampled.structuredContent);
  const parsed = windowsProcessSamplingResultSchema.parse(
    evidence.normalized_result,
  );
  expect(parsed.process.pid).toBe(5555);
  expect(parsed.memory_summary.final_private_bytes).toBe(12_000_000);
  expect(parsed.modules.third_party_count).toBe(0);
  expect(parsed.coverage).toBe("complete");

  const closed = await client.callTool({
    name: "close_binary",
    arguments: {},
  });
  expect(closed.isError).not.toBe(true);
});
